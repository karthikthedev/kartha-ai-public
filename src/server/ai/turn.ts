import Anthropic from '@anthropic-ai/sdk';
import type { BusinessRow } from '../business.ts';
import type { AppConfig } from '../config.ts';
import type { Database, Queryable } from '../db/client.ts';
import { listApprovedKnowledge } from '../knowledge.ts';
import { loggableError } from '../log.ts';
import { sha256 } from '../security.ts';
import { serverSideFallbackFor } from './models.ts';
import { buildSystemPrompt, timeNote } from './prompt.ts';
import { hasVisibleSelfCorrection, replaceReplyText, reviseReply } from './reply-check.ts';
import { executeTool, RECEPTIONIST_TOOLS, type ToolEffect } from './tools.ts';

type Block = Anthropic.Beta.BetaContentBlockParam;
type ApiMessage = Anthropic.Beta.BetaMessageParam;

export type MessageKind = 'customer' | 'assistant' | 'tool_results' | 'notice';

/** Fixed replies Kartha sends itself when the AI can't produce one. */
export const notices = {
  unavailable: 'Sorry, I’m having trouble replying right now. Please share your name and mobile number, or try again in a few minutes, and the team will get back to you.',
  declined: 'Sorry, I can’t help with that here. If you share your name and mobile number, someone from the team can get back to you.',
  incomplete: 'Thanks, I’ve noted that. Is there anything else I can help you with?',
} as const;

const MAX_TOKENS = 8000;
/** Tool rounds per customer message (a lead save plus a follow-up needs at most two). */
const MAX_TOOL_ROUNDS = 3;
/** The whole turn must finish inside Netlify's 60-second function limit. */
const TURN_BUDGET_MS = 45_000;
const MIN_CALL_MS = 10_000;
/** Time left in the turn below which a self-correcting reply is not revised (the notice goes instead) rather than risk the limit. */
const MIN_REVISION_MS = 8_000;
/** Stop reasons meaning the reply was cut off before it ended, so its text may stop mid-sentence. */
const CUT_OFF: ReadonlySet<string> = new Set(['max_tokens', 'model_context_window_exceeded']);

export type TurnInput = {
  db: Database;
  anthropic: Anthropic;
  ai: AppConfig['ai'];
  business: BusinessRow;
  conversation: { id: string; is_test: boolean };
  customerText: string;
  now: Date;
};

export type TurnResult = { reply: string; kind: 'assistant' | 'notice' } & Required<ToolEffect>;

type PendingMessage = {
  role: 'user' | 'assistant';
  kind: MessageKind;
  content: Block[];
  displayText: string | null;
  model?: string;
  stopReason?: string | null;
  usage?: unknown;
};

const textOf = (content: readonly { type: string }[]) =>
  content
    .filter((b): b is Anthropic.Beta.BetaTextBlockParam => b.type === 'text')
    .map((b) => b.text)
    .join('\n\n')
    .trim();

/**
 * Prepares an assistant turn for storage and replay.
 * - After a server-side fallback, blocks produced before the switch are not replayed (except text),
 *   as the fallback docs require. Non-streaming responses normally omit them already.
 * - A reply cut off by max_tokens may end with a half-written tool call; it is dropped because it can
 *   never get a matching tool result.
 */
export function prepareAssistantContent(content: Anthropic.Beta.BetaContentBlock[], stopReason: string | null): Block[] {
  let blocks = [...content] as unknown as (Block & { type: string })[];
  const lastFallback = blocks.map((b) => b.type).lastIndexOf('fallback');
  if (lastFallback > 0) {
    const dropBeforeSwitch = new Set(['thinking', 'redacted_thinking', 'tool_use', 'server_tool_use']);
    blocks = blocks.filter((b, i) => i >= lastFallback || !dropBeforeSwitch.has(b.type));
  }
  if (stopReason === 'max_tokens') blocks = blocks.filter((b) => b.type !== 'tool_use');
  return blocks as Block[];
}

async function loadHistory(db: Queryable, businessId: string, conversationId: string): Promise<{ messages: ApiMessage[]; lastSeq: number }> {
  const rows = await db.query<{ seq: number; role: 'user' | 'assistant'; content: Block[] }>(
    `SELECT seq, role, content FROM messages WHERE business_id = $1 AND conversation_id = $2 ORDER BY seq`,
    [businessId, conversationId],
  );
  return { messages: rows.rows.map((r) => ({ role: r.role, content: r.content })), lastSeq: rows.rows.at(-1)?.seq ?? 0 };
}

async function insertMessage(db: Queryable, businessId: string, conversationId: string, seq: number, m: PendingMessage, now: Date) {
  await db.query(
    `INSERT INTO messages (business_id, conversation_id, seq, role, kind, content, display_text, model, stop_reason, usage, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      businessId,
      conversationId,
      seq,
      m.role,
      m.kind,
      JSON.stringify(m.content),
      m.displayText,
      m.model ?? null,
      m.stopReason ?? null,
      m.usage === undefined ? null : JSON.stringify(m.usage),
      now,
    ],
  );
}

/**
 * Answers one customer message.
 *
 * The conversation is replayed to Claude exactly as stored (append-only), so thinking blocks from
 * earlier turns stay valid. The caller must hold the conversation's turn lock (see chat.ts).
 */
export async function runTurn(input: TurnInput): Promise<TurnResult> {
  const { db, anthropic, ai, business, conversation, now } = input;
  const startedAt = Date.now();
  const history = await loadHistory(db, business.id, conversation.id);
  let seq = history.lastSeq;

  // 1. Store the customer's message straight away, so it is never lost even if the AI call fails.
  const customerContent: Block[] = [
    { type: 'text', text: timeNote(business.timezone, now) },
    { type: 'text', text: input.customerText },
  ];
  await insertMessage(db, business.id, conversation.id, ++seq, { role: 'user', kind: 'customer', content: customerContent, displayText: input.customerText }, now);
  const messages: ApiMessage[] = [...history.messages, { role: 'user', content: customerContent }];

  // 2. Build the request. Everything except `messages` is identical on every call for this business.
  const system = buildSystemPrompt(business, await listApprovedKnowledge(db, business.id));
  // Requests use the Claude Messages format for every provider (see ai/client.ts); non-Claude
  // adapters ignore the Claude-only options below.
  const serverSideFallback = serverSideFallbackFor(ai.model);
  const baseParams = {
    model: ai.model,
    max_tokens: MAX_TOKENS,
    system: [{ type: 'text' as const, text: system }],
    tools: RECEPTIONIST_TOOLS,
    tool_choice: { type: 'auto' as const },
    // Thinking is always on for these models; effort sets how much. If the stored history ever stops
    // matching (for example the owner edited the business information mid-conversation), the API drops
    // the earlier reasoning instead of rejecting the request.
    thinking: { type: 'adaptive' as const, block_binding: { prefix_mismatch_behavior: 'drop_block' as const } },
    output_config: { effort: ai.effort },
    // Automatic prompt caching of the stable prefix (instructions, tools and earlier messages).
    cache_control: { type: 'ephemeral' as const },
    metadata: { user_id: sha256(`kartha:${conversation.id}`).slice(0, 32) },
    betas: [
      'thinking-binding-controls-2026-08-01',
      // Retry a safety-classifier decline on a fallback model chosen by Anthropic, server-side.
      ...(serverSideFallback ? (['server-side-fallback-2026-07-01'] as const) : []),
    ] as Anthropic.Beta.AnthropicBeta[],
    ...(serverSideFallback ? { fallbacks: 'default' as const } : {}),
  };

  // 3. Call Claude, running any tools it asks for, until it gives a final reply.
  const pending: PendingMessage[] = [];
  const effect: Required<ToolEffect> = { leadSaved: false, handoffRequested: false };
  let reply = '';
  let notice: string | undefined;
  /** A final reply that could not be sent as it was, replaced by the notice before anything was shown or stored. */
  let dropped: PendingMessage | undefined;

  for (let round = 1; ; round++) {
    const remaining = TURN_BUDGET_MS - (Date.now() - startedAt);
    if (remaining < MIN_CALL_MS) {
      notice = notices.incomplete;
      break;
    }
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await anthropic.beta.messages.create({ ...baseParams, messages }, { timeout: Math.min(30_000, remaining - 3_000) });
    } catch (error) {
      const status = error instanceof Anthropic.APIError ? error.status : undefined;
      console.error(`[ai] conversation ${conversation.id}: ${ai.mode} request failed${status ? ` (HTTP ${status})` : ''}:`, loggableError(error));
      notice = notices.unavailable;
      break;
    }
    if (response.input_transformations?.length) {
      console.warn(`[ai] conversation ${conversation.id}: input transformations`, JSON.stringify(response.input_transformations));
    }
    // A decline (after any fallback) has no usable content and is not added to the history.
    if (response.stop_reason === 'refusal') {
      console.warn(`[ai] conversation ${conversation.id}: request declined`, JSON.stringify(response.stop_details ?? null));
      notice = notices.declined;
      break;
    }

    const content = prepareAssistantContent(response.content, response.stop_reason);
    // Run exactly the tool calls that are kept in the stored turn, so every tool result has its call.
    const toolUses = response.stop_reason === 'tool_use' ? content.filter((b): b is Anthropic.Beta.BetaToolUseBlockParam => b.type === 'tool_use') : [];
    const text = textOf(content);
    const assistant: PendingMessage = {
      role: 'assistant',
      kind: 'assistant',
      content,
      displayText: text || null,
      model: response.model,
      stopReason: response.stop_reason,
      usage: response.usage,
    };
    pending.push(assistant);
    messages.push({ role: 'assistant', content });

    if (!toolUses.length) {
      // A reply known to be incomplete or self-contradictory is never shown, stored or replayed: it is
      // dropped from the turn and the fixed notice goes instead. Earlier tool rounds are kept as they are.
      const dropReply = (why: string) => {
        console.warn(`[ai] conversation ${conversation.id}: ${why}; sending the notice instead`);
        pending.splice(pending.indexOf(assistant), 1);
        dropped = assistant;
        notice = notices.unavailable;
      };
      if (CUT_OFF.has(response.stop_reason ?? '')) {
        dropReply(`the reply was cut off (${response.stop_reason})`);
      } else if (text) {
        reply = text;
        // Verify the final reply before anyone sees it: one that corrects itself half-way is rewritten
        // into a single consistent answer, and only that version is shown, stored and replayed.
        if (hasVisibleSelfCorrection(text)) {
          const left = TURN_BUDGET_MS - (Date.now() - startedAt);
          const revised = left >= MIN_REVISION_MS ? await reviseReply(anthropic, ai.model, text, Math.min(15_000, left - 2_000)) : null;
          if (revised) {
            assistant.content = replaceReplyText(content, revised.text);
            assistant.displayText = revised.text;
            assistant.usage = { ...response.usage, revision: revised.usage };
            messages[messages.length - 1] = { role: 'assistant', content: assistant.content };
            reply = revised.text;
          } else {
            dropReply('the reply corrects itself and could not be revised');
          }
        }
      } else {
        // A reply with no text (rare): show a neutral line and keep it in the history too.
        assistant.content = [...content, { type: 'text', text: notices.incomplete }];
        assistant.displayText = notices.incomplete;
        messages[messages.length - 1] = { role: 'assistant', content: assistant.content };
        reply = notices.incomplete;
      }
      break;
    }

    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const block of toolUses) {
      const outcome = await executeTool(block, { db, businessId: business.id, conversationId: conversation.id, isTest: conversation.is_test, now });
      results.push(outcome.result);
      if (outcome.effect.leadSaved) effect.leadSaved = true;
      if (outcome.effect.handoffRequested) effect.handoffRequested = true;
    }
    pending.push({ role: 'user', kind: 'tool_results', content: results, displayText: null });
    messages.push({ role: 'user', content: results });
    if (round >= MAX_TOOL_ROUNDS) {
      notice = notices.incomplete;
      break;
    }
  }

  if (notice) {
    reply = notice;
    // A dropped reply's model, stop reason and token usage stay on the notice that replaced it.
    pending.push({ ...dropped, role: 'assistant', kind: 'notice', content: [{ type: 'text', text: notice }], displayText: notice });
  }

  // 4. Store the rest of the turn atomically, so the history always has complete tool rounds.
  await db.transaction(async (tx) => {
    for (const m of pending) await insertMessage(tx, business.id, conversation.id, ++seq, m, now);
    await tx.query(`UPDATE conversations SET last_message_at = $3 WHERE business_id = $1 AND id = $2`, [business.id, conversation.id, now]);
  });

  return { reply, kind: notice ? 'notice' : 'assistant', ...effect };
}
