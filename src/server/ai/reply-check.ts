import type Anthropic from '@anthropic-ai/sdk';
import { loggableError } from '../log.ts';

/**
 * Final-reply verification. A model sometimes "thinks out loud" in the visible reply and corrects
 * itself half-way ("we open again tomorrow... actually, Sunday is our closed day"). Such a reply is
 * rewritten into one consistent answer before the customer sees it or it is stored. If it can't be
 * rewritten, it is not sent at all: the customer gets the fixed notice instead (ai/turn.ts).
 *
 * The check is a cheap pattern match, so ordinary replies cost nothing extra; only a flagged reply
 * gets one small rewrite call. Replacing the text after the reply's thinking block keeps that block
 * valid for replay (verified against the API: the block is bound to what comes before it).
 */

const SELF_CORRECTION: RegExp[] = [
  // Trailing off, then correcting: "tomorrow... actually, Sunday", "9 am — wait, 10 am".
  /(?:\.{3}|…|—|–|\s-\s)\s*(?:actually|wait|hold on|oops|correction|scratch that|i mean)\b/i,
  // Mid-sentence reversal: "Sunday, actually no, Monday".
  /[,;]\s*actually,?\s+(?:no|wait)\b/i,
  // Explicit corrections.
  /\b(?:sorry|oops),?\s+(?:i meant|i mean|my mistake|i was wrong|scratch that)\b/i,
  /\b(?:let me correct (?:that|myself)|i made a mistake|i misspoke|i stand corrected|scratch that|my mistake)\b/i,
  // A sentence that starts by stopping itself: "Wait, ...", "Hold on, ...", "Correction: ...".
  /(?:^|[.!?…]\s+)(?:wait|hold on|correction)\s*[,.:!—–-]/i,
  // Hinglish and Hindi: "galti ho gayi" (I made a mistake).
  /\bgalti ho ga(?:yi|ya|i)\b|गलती हो ग/i,
];

export function hasVisibleSelfCorrection(text: string): boolean {
  return SELF_CORRECTION.some((pattern) => pattern.test(text));
}

export const REVISE_SYSTEM = `You check one reply from a business's virtual receptionist before it is sent to a customer.

The reply may correct or contradict itself, for example "we open again tomorrow... actually, we're closed on Sundays, so on Monday at 10 am". Rewrite it so it gives only the final, corrected information, once and clearly. Keep everything else the corrected version says: facts, numbers, questions, offers to help and any message quoted from the business. Keep the same language, script and tone, and keep it short. Don't add information and don't mention that anything was corrected.

If the reply does not correct itself, return it unchanged.`;

const REVISION_FORMAT = {
  type: 'json_schema' as const,
  schema: { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false },
};

/**
 * Rewrites a self-correcting reply into its final answer. Returns null when the rewrite is unusable
 * (API error, refusal, empty, longer than the draft, or still correcting itself); the caller then
 * sends the fixed notice instead of the draft.
 */
export async function reviseReply(
  anthropic: Anthropic,
  model: string,
  draft: string,
  timeoutMs: number,
): Promise<{ text: string; usage: unknown } | null> {
  try {
    const response = await anthropic.beta.messages.create(
      {
        model,
        max_tokens: 2000,
        system: REVISE_SYSTEM,
        messages: [{ role: 'user', content: `<reply>\n${draft}\n</reply>` }],
        output_config: { effort: 'low', format: REVISION_FORMAT },
      },
      { timeout: timeoutMs },
    );
    if (response.stop_reason !== 'end_turn') return null;
    const raw = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    const text = String((JSON.parse(raw) as { reply?: unknown }).reply ?? '').trim();
    if (!text || text.length > draft.length + 40 || hasVisibleSelfCorrection(text)) return null;
    return { text, usage: response.usage };
  } catch (error) {
    // Never the parse error's message: it quotes the start of the model's answer, which can name the customer.
    console.warn(`[ai] reply revision failed: ${error instanceof SyntaxError ? 'the answer was not valid JSON' : loggableError(error)}`);
    return null;
  }
}

/** The assistant turn with its text replaced by `text`; every other block keeps its place. */
export function replaceReplyText<B extends { type: string }>(content: B[], text: string): B[] {
  const firstText = content.findIndex((b) => b.type === 'text');
  const others = content.filter((b) => b.type !== 'text');
  const block = { type: 'text', text } as unknown as B;
  if (firstText < 0) return [...others, block];
  const before = content.slice(0, firstText).filter((b) => b.type !== 'text').length;
  return [...others.slice(0, before), block, ...others.slice(before)];
}
