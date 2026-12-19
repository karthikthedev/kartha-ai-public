import { z } from 'zod';
import { limits } from '../shared/domain.ts';
import { runTurn } from './ai/turn.ts';
import { getOwner } from './auth.ts';
import { findBusinessByPublicKey, type BusinessRow } from './business.ts';
import type { RequestContext } from './context.ts';
import { maybeOne, one } from './db/client.ts';
import { HttpError, json, readJson } from './http.ts';
import { enforceLimit } from './ratelimit.ts';
import { keyedHash, randomToken, sha256 } from './security.ts';

/** How long a reply may hold a conversation's turn lock (longer than the function time limit). */
const TURN_LOCK_SECONDS = 90;

const businessKey = z.string().trim().regex(/^[A-Za-z0-9_-]{16,64}$/, 'Invalid chat link.');
const conversationRef = {
  conversationId: z.uuid(),
  visitorToken: z.string().min(20).max(100),
};

const sendSchema = z.object({
  businessKey,
  conversationId: conversationRef.conversationId.optional(),
  visitorToken: conversationRef.visitorToken.optional(),
  message: z
    .string()
    .trim()
    .min(1, 'Type a message.')
    .max(limits.customerMessageChars, `Messages can be up to ${limits.customerMessageChars} characters.`),
});

const historySchema = z.object({ businessKey, ...conversationRef });

type ConversationRow = { id: string; is_test: boolean; customer_message_count: number };

async function loadBusiness(ctx: RequestContext, key: string): Promise<{ business: BusinessRow; isOwnerPreview: boolean }> {
  const business = await findBusinessByPublicKey(ctx.deps.db, key);
  if (!business) throw new HttpError(404, 'chat_not_found', 'This chat link is not valid.');
  // The signed-in owner can try their own assistant before switching the public link on.
  const owner = await getOwner(ctx);
  return { business, isOwnerPreview: owner?.businessId === business.id };
}

async function findConversation(ctx: RequestContext, businessId: string, id: string, visitorToken: string): Promise<ConversationRow> {
  const row = maybeOne(
    await ctx.deps.db.query<ConversationRow>(
      `SELECT id, is_test, customer_message_count FROM conversations
        WHERE business_id = $1 AND id = $2 AND visitor_token_hash = $3`,
      [businessId, id, sha256(visitorToken)],
    ),
  );
  if (!row) throw new HttpError(404, 'conversation_not_found', 'This conversation has ended. Start a new one.');
  return row;
}

// ---------- Handlers ----------

/** What the chat page needs to show before the first message. */
export async function publicBusiness(ctx: RequestContext): Promise<Response> {
  const parsed = businessKey.safeParse(ctx.url.searchParams.get('key'));
  if (!parsed.success) throw new HttpError(404, 'chat_not_found', 'This chat link is not valid.');
  const { business, isOwnerPreview } = await loadBusiness(ctx, parsed.data);
  return json({
    business: {
      name: business.name,
      greeting: business.greeting,
      chatEnabled: business.chat_enabled && !business.deactivated_at,
      ownerPreview: isOwnerPreview,
      aiMode: ctx.deps.config.ai.mode,
    },
  });
}

export async function sendMessage(ctx: RequestContext): Promise<Response> {
  const { db, config } = ctx.deps;
  const body = await readJson(ctx.req, sendSchema);
  const { business, isOwnerPreview } = await loadBusiness(ctx, body.businessKey);
  // A business Kartha has deactivated isn't served at all, not even as its owner's preview.
  if (business.deactivated_at) throw new HttpError(403, 'chat_disabled', 'This chat isn’t available right now. Please contact the business directly.');
  if (!business.chat_enabled && !isOwnerPreview) {
    throw new HttpError(403, 'chat_disabled', `${business.name} hasn't switched on chat yet.`);
  }
  if (!ctx.deps.anthropic) throw new HttpError(503, 'ai_not_configured', 'The assistant is not available right now. Please try again later.');

  const now = ctx.deps.now();
  const ipHash = keyedHash(config.hashSecret, 'ip', ctx.clientIp);
  // Abuse and cost limits: per visitor IP, and an overall daily ceiling per business.
  await enforceLimit(db, { bucket: `chat-ip:${business.id}:${ipHash}`, windowSeconds: 600, max: 30, message: 'You’re sending messages too quickly. Please wait a few minutes.' }, now);
  await enforceLimit(
    db,
    { bucket: `chat-day:${business.id}`, windowSeconds: 86_400, max: config.chatDailyLimitPerBusiness, message: 'The assistant has reached its limit for today. Please try again tomorrow or contact the business directly.' },
    now,
  );

  let conversation: ConversationRow;
  let visitorToken: string | undefined;
  if (body.conversationId && body.visitorToken) {
    conversation = await findConversation(ctx, business.id, body.conversationId, body.visitorToken);
  } else {
    await enforceLimit(db, { bucket: `chat-new:${business.id}:${ipHash}`, windowSeconds: 3600, max: 20, message: 'Too many new conversations. Please try again later.' }, now);
    visitorToken = randomToken(24);
    conversation = one(
      await db.query<ConversationRow>(
        `INSERT INTO conversations (business_id, is_test, visitor_token_hash, ai_mode, created_at, last_message_at)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING id, is_test, customer_message_count`,
        [business.id, isOwnerPreview, sha256(visitorToken), config.ai.mode === 'mock' ? 'mock' : 'claude', now],
      ),
    );
  }
  if (conversation.customer_message_count >= limits.customerMessagesPerConversation) {
    throw new HttpError(429, 'conversation_limit', 'This conversation has reached its message limit. Please start a new chat or contact the business directly.');
  }

  // Take the conversation's turn lock, so a double-send can't interleave two replies.
  const locked = await db.query(
    `UPDATE conversations
        SET turn_lock_until = $3, customer_message_count = customer_message_count + 1
      WHERE business_id = $1 AND id = $2 AND (turn_lock_until IS NULL OR turn_lock_until < $4)`,
    [business.id, conversation.id, new Date(now.getTime() + TURN_LOCK_SECONDS * 1000), now],
  );
  if (!locked.rowCount) throw new HttpError(409, 'reply_in_progress', 'Please wait for the reply to your last message.');

  try {
    const turn = await runTurn({ db, anthropic: ctx.deps.anthropic, ai: config.ai, business, conversation, customerText: body.message, now });
    return json({
      conversationId: conversation.id,
      ...(visitorToken ? { visitorToken } : {}),
      reply: { text: turn.reply, kind: turn.kind },
      leadSaved: turn.leadSaved,
      handoffRequested: turn.handoffRequested,
    });
  } finally {
    await db.query(`UPDATE conversations SET turn_lock_until = NULL WHERE business_id = $1 AND id = $2`, [business.id, conversation.id]);
  }
}

/** The visible messages of a conversation, for the customer's browser to restore after a reload. */
export async function conversationHistory(ctx: RequestContext): Promise<Response> {
  const body = await readJson(ctx.req, historySchema);
  const { business } = await loadBusiness(ctx, body.businessKey);
  const conversation = await findConversation(ctx, business.id, body.conversationId, body.visitorToken);
  const rows = await ctx.deps.db.query<{ kind: string; display_text: string; created_at: Date }>(
    `SELECT kind, display_text, created_at FROM messages
      WHERE business_id = $1 AND conversation_id = $2 AND display_text IS NOT NULL AND kind IN ('customer', 'assistant', 'notice')
      ORDER BY seq`,
    [business.id, conversation.id],
  );
  return json({
    messages: rows.rows.map((r) => ({ from: r.kind === 'customer' ? 'customer' : 'assistant', text: r.display_text, at: r.created_at })),
  });
}
