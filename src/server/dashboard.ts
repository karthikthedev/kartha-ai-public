import { z } from 'zod';
import { LEAD_STATUSES } from '../shared/domain.ts';
import { buildSystemPrompt } from './ai/prompt.ts';
import { requireBusinessOwner } from './auth.ts';
import { getBusiness } from './business.ts';
import type { RequestContext } from './context.ts';
import { maybeOne } from './db/client.ts';
import { HttpError, json, parseId, readJson, type RouteParams } from './http.ts';
import { listApprovedKnowledge } from './knowledge.ts';

type LeadRow = {
  id: string;
  conversation_id: string;
  customer_name: string;
  phone: string;
  email: string | null;
  service: string | null;
  preferred_time: string | null;
  notes: string | null;
  request_type: string;
  urgency: string;
  status: string;
  owner_notes: string | null;
  is_test: boolean;
  created_at: Date;
  updated_at: Date;
  needs_human: boolean;
  handoff_reason: string | null;
  handoff_urgency: string | null;
  handoff_summary: string | null;
  handoff_requested_at: Date | null;
};

/** The handover lives on the conversation, separate from the enquiry; leads show it alongside. */
const HANDOFF_COLUMNS = 'c.needs_human, c.handoff_reason, c.handoff_urgency, c.handoff_summary, c.handoff_requested_at';

function toLeadDto(l: LeadRow) {
  return {
    id: l.id,
    conversationId: l.conversation_id,
    customerName: l.customer_name,
    phone: l.phone,
    email: l.email,
    service: l.service,
    preferredTime: l.preferred_time,
    notes: l.notes,
    requestType: l.request_type,
    urgency: l.urgency,
    status: l.status,
    ownerNotes: l.owner_notes,
    isTest: l.is_test,
    needsHuman: l.needs_human,
    handoff: l.handoff_requested_at
      ? { reason: l.handoff_reason, urgency: l.handoff_urgency, summary: l.handoff_summary, requestedAt: l.handoff_requested_at }
      : null,
    createdAt: l.created_at,
    updatedAt: l.updated_at,
  };
}

const includeTests = (ctx: RequestContext) => ctx.url.searchParams.get('tests') === 'include';

// ---------- Leads ----------

export async function listLeads(ctx: RequestContext): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const status = z.enum(LEAD_STATUSES).optional().safeParse(ctx.url.searchParams.get('status') ?? undefined);
  const result = await ctx.deps.db.query<LeadRow>(
    `SELECT l.*, ${HANDOFF_COLUMNS}
       FROM leads l JOIN conversations c ON c.business_id = l.business_id AND c.id = l.conversation_id
      WHERE l.business_id = $1 AND ($2::text IS NULL OR l.status = $2) AND ($3 OR NOT l.is_test)
      ORDER BY l.created_at DESC
      LIMIT 200`,
    [owner.businessId, status.success ? (status.data ?? null) : null, includeTests(ctx)],
  );
  return json({ leads: result.rows.map(toLeadDto) });
}

const leadUpdate = z
  .object({
    status: z.enum(LEAD_STATUSES),
    ownerNotes: z
      .string()
      .trim()
      .max(2000)
      .transform((v) => (v === '' ? null : v))
      .nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update.');

export async function updateLead(ctx: RequestContext, params: RouteParams): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const id = parseId(params.id, 'Lead');
  const body = await readJson(ctx.req, leadUpdate);
  const row = maybeOne(
    await ctx.deps.db.query<LeadRow>(
      `UPDATE leads l
          SET status = coalesce($3, l.status),
              owner_notes = CASE WHEN $4 THEN $5 ELSE l.owner_notes END,
              updated_at = $6
         FROM conversations c
        WHERE l.business_id = $1 AND l.id = $2 AND c.business_id = l.business_id AND c.id = l.conversation_id
        RETURNING l.*, ${HANDOFF_COLUMNS}`,
      [owner.businessId, id, body.status ?? null, body.ownerNotes !== undefined, body.ownerNotes ?? null, ctx.deps.now()],
    ),
  );
  if (!row) throw new HttpError(404, 'not_found', 'Lead not found.');
  return json({ lead: toLeadDto(row) });
}

// ---------- Conversations ----------

export async function listConversations(ctx: RequestContext): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const attentionOnly = ctx.url.searchParams.get('filter') === 'attention';
  const result = await ctx.deps.db.query<{
    id: string;
    is_test: boolean;
    ai_mode: string;
    needs_human: boolean;
    handoff_reason: string | null;
    handoff_urgency: string | null;
    customer_message_count: number;
    created_at: Date;
    last_message_at: Date;
    lead_name: string | null;
    last_customer_text: string | null;
  }>(
    `SELECT c.id, c.is_test, c.ai_mode, c.needs_human, c.handoff_reason, c.handoff_urgency, c.customer_message_count,
            c.created_at, c.last_message_at, l.customer_name AS lead_name,
            (SELECT m.display_text FROM messages m
              WHERE m.business_id = c.business_id AND m.conversation_id = c.id AND m.kind = 'customer'
              ORDER BY m.seq DESC LIMIT 1) AS last_customer_text
       FROM conversations c
       LEFT JOIN leads l ON l.business_id = c.business_id AND l.conversation_id = c.id
      WHERE c.business_id = $1 AND ($2 OR NOT c.is_test) AND (NOT $3 OR c.needs_human)
      ORDER BY c.last_message_at DESC
      LIMIT 200`,
    [owner.businessId, includeTests(ctx), attentionOnly],
  );
  return json({
    conversations: result.rows.map((c) => ({
      id: c.id,
      isTest: c.is_test,
      aiMode: c.ai_mode,
      needsHuman: c.needs_human,
      handoffReason: c.handoff_reason,
      handoffUrgency: c.handoff_urgency,
      customerMessages: c.customer_message_count,
      leadName: c.lead_name,
      lastCustomerText: c.last_customer_text,
      createdAt: c.created_at,
      lastMessageAt: c.last_message_at,
    })),
  });
}

type StoredBlock = { type: string; name?: string; input?: Record<string, unknown>; content?: string; is_error?: boolean };

/** A transcript for the owner: what each side said, plus what the assistant did (tool calls). */
export async function getConversation(ctx: RequestContext, params: RouteParams): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const id = parseId(params.id, 'Conversation');
  const { db } = ctx.deps;
  const conversation = maybeOne(
    await db.query<{
      id: string;
      is_test: boolean;
      ai_mode: string;
      needs_human: boolean;
      handoff_reason: string | null;
      handoff_urgency: string | null;
      handoff_summary: string | null;
      handoff_requested_at: Date | null;
      handoff_resolved_at: Date | null;
      created_at: Date;
      last_message_at: Date;
    }>(`SELECT * FROM conversations WHERE business_id = $1 AND id = $2`, [owner.businessId, id]),
  );
  if (!conversation) throw new HttpError(404, 'not_found', 'Conversation not found.');

  const rows = await db.query<{ seq: number; kind: string; content: StoredBlock[]; display_text: string | null; model: string | null; created_at: Date }>(
    `SELECT seq, kind, content, display_text, model, created_at FROM messages WHERE business_id = $1 AND conversation_id = $2 ORDER BY seq`,
    [owner.businessId, id],
  );
  const entries = rows.rows.flatMap((m) => {
    const out: { seq: number; type: string; text: string; at: Date; detail?: unknown }[] = [];
    if (m.kind === 'customer' && m.display_text) out.push({ seq: m.seq, type: 'customer', text: m.display_text, at: m.created_at });
    if ((m.kind === 'assistant' || m.kind === 'notice') && m.display_text) {
      out.push({ seq: m.seq, type: m.kind === 'notice' ? 'notice' : 'assistant', text: m.display_text, at: m.created_at });
    }
    if (m.kind === 'assistant') {
      for (const block of m.content) {
        if (block.type === 'tool_use' && block.name) out.push({ seq: m.seq, type: 'action', text: block.name, at: m.created_at, detail: block.input });
      }
    }
    if (m.kind === 'tool_results') {
      for (const block of m.content) {
        if (block.type === 'tool_result' && block.is_error) out.push({ seq: m.seq, type: 'action_error', text: String(block.content ?? ''), at: m.created_at });
      }
    }
    return out;
  });

  const lead = maybeOne(
    await db.query<LeadRow>(
      `SELECT l.*, ${HANDOFF_COLUMNS}
         FROM leads l JOIN conversations c ON c.business_id = l.business_id AND c.id = l.conversation_id
        WHERE l.business_id = $1 AND l.conversation_id = $2`,
      [owner.businessId, id],
    ),
  );
  return json({
    conversation: {
      id: conversation.id,
      isTest: conversation.is_test,
      aiMode: conversation.ai_mode,
      needsHuman: conversation.needs_human,
      handoffReason: conversation.handoff_reason,
      handoffUrgency: conversation.handoff_urgency,
      handoffSummary: conversation.handoff_summary,
      handoffRequestedAt: conversation.handoff_requested_at,
      handoffResolvedAt: conversation.handoff_resolved_at,
      createdAt: conversation.created_at,
      lastMessageAt: conversation.last_message_at,
    },
    lead: lead ? toLeadDto(lead) : null,
    entries,
  });
}

const conversationUpdate = z.object({ needsHuman: z.literal(false) });

/** Marks a handed-over conversation as dealt with. */
export async function updateConversation(ctx: RequestContext, params: RouteParams): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const id = parseId(params.id, 'Conversation');
  await readJson(ctx.req, conversationUpdate);
  const result = await ctx.deps.db.query(
    `UPDATE conversations SET needs_human = false, handoff_resolved_at = $3 WHERE business_id = $1 AND id = $2`,
    [owner.businessId, id, ctx.deps.now()],
  );
  if (!result.rowCount) throw new HttpError(404, 'not_found', 'Conversation not found.');
  return json({ ok: true });
}

/** Exactly what the assistant is told for this business: shown to the owner for transparency. */
export async function assistantPrompt(ctx: RequestContext): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const business = await getBusiness(ctx.deps.db, owner.businessId);
  const knowledge = await listApprovedKnowledge(ctx.deps.db, owner.businessId);
  const { ai } = ctx.deps.config;
  return json({ systemPrompt: buildSystemPrompt(business, knowledge), approvedItems: knowledge.length, ai: { mode: ai.mode, model: ai.model, effort: ai.effort } });
}
