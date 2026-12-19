import { z } from 'zod';
import { KNOWLEDGE_KINDS, KNOWLEDGE_STATUSES, limits, type KnowledgeKind, type KnowledgeStatus } from '../shared/domain.ts';
import { requireBusinessOwner } from './auth.ts';
import type { RequestContext } from './context.ts';
import { maybeOne, one, type Queryable } from './db/client.ts';
import { HttpError, json, parseId, readJson, type RouteParams } from './http.ts';

export type KnowledgeRow = {
  id: string;
  business_id: string;
  kind: KnowledgeKind;
  title: string;
  content: string;
  status: KnowledgeStatus;
  approved_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

function toDto(k: KnowledgeRow) {
  return {
    id: k.id,
    kind: k.kind,
    title: k.title,
    content: k.content,
    status: k.status,
    approvedAt: k.approved_at,
    createdAt: k.created_at,
    updatedAt: k.updated_at,
  };
}

/**
 * Approved items in a stable order (kind order from src/shared/domain.ts, then creation order).
 * The order matters: it keeps the assistant's prompt byte-identical between messages, which keeps
 * prompt caching and replayed thinking blocks valid.
 */
export async function listApprovedKnowledge(db: Queryable, businessId: string): Promise<KnowledgeRow[]> {
  const result = await db.query<KnowledgeRow>(
    `SELECT * FROM knowledge_items WHERE business_id = $1 AND status = 'approved'
      ORDER BY array_position($2::text[], kind), created_at, id`,
    [businessId, [...KNOWLEDGE_KINDS]],
  );
  return result.rows;
}

const title = z.string().trim().min(1, 'Enter a title.').max(limits.knowledgeTitleChars, `Use at most ${limits.knowledgeTitleChars} characters.`);
const content = z
  .string()
  .trim()
  .min(1, 'Enter the information.')
  .max(limits.knowledgeContentChars, `Use at most ${limits.knowledgeContentChars} characters.`);
const kind = z.enum(KNOWLEDGE_KINDS, { message: 'Choose a type.' });

const createSchema = z.object({ kind, title, content, approve: z.boolean().default(false) });
const updateSchema = z
  .object({ kind, title, content, status: z.enum(KNOWLEDGE_STATUSES) })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update.');

async function approvedChars(db: Queryable, businessId: string, excludeId?: string): Promise<number> {
  const row = one(
    await db.query<{ total: number }>(
      `SELECT coalesce(sum(char_length(title) + char_length(content)), 0)::int AS total
         FROM knowledge_items WHERE business_id = $1 AND status = 'approved' AND id IS DISTINCT FROM $2`,
      [businessId, excludeId ?? null],
    ),
  );
  return row.total;
}

function assertApprovedBudget(current: number, adding: number) {
  if (current + adding > limits.knowledgeApprovedTotalChars) {
    throw new HttpError(
      422,
      'knowledge_too_large',
      `Approved information is limited to ${limits.knowledgeApprovedTotalChars.toLocaleString('en-IN')} characters in total. Shorten or unapprove some items first.`,
    );
  }
}

async function findItem(db: Queryable, businessId: string, id: string): Promise<KnowledgeRow> {
  const row = maybeOne(await db.query<KnowledgeRow>(`SELECT * FROM knowledge_items WHERE business_id = $1 AND id = $2`, [businessId, id]));
  // Items of other businesses are indistinguishable from items that don't exist.
  if (!row) throw new HttpError(404, 'not_found', 'Item not found.');
  return row;
}

// ---------- Handlers ----------

export async function listKnowledge(ctx: RequestContext): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const result = await ctx.deps.db.query<KnowledgeRow>(
    `SELECT * FROM knowledge_items WHERE business_id = $1 ORDER BY array_position($2::text[], kind), created_at, id`,
    [owner.businessId, [...KNOWLEDGE_KINDS]],
  );
  return json({
    items: result.rows.map(toDto),
    approvedChars: await approvedChars(ctx.deps.db, owner.businessId),
    maxApprovedChars: limits.knowledgeApprovedTotalChars,
  });
}

export async function createKnowledge(ctx: RequestContext): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const body = await readJson(ctx.req, createSchema);
  const { db } = ctx.deps;
  const now = ctx.deps.now();
  const count = one(await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM knowledge_items WHERE business_id = $1`, [owner.businessId])).n;
  if (count >= limits.knowledgeItemsPerBusiness) {
    throw new HttpError(422, 'too_many_items', `You can add up to ${limits.knowledgeItemsPerBusiness} items.`);
  }
  if (body.approve) assertApprovedBudget(await approvedChars(db, owner.businessId), body.title.length + body.content.length);
  const row = one(
    await db.query<KnowledgeRow>(
      `INSERT INTO knowledge_items (business_id, kind, title, content, status, approved_at, approved_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING *`,
      [owner.businessId, body.kind, body.title, body.content, body.approve ? 'approved' : 'draft', body.approve ? now : null, body.approve ? owner.userId : null, now],
    ),
  );
  return json({ item: toDto(row) }, { status: 201 });
}

/**
 * Updates an item. Changing its text or type sends it back to draft unless the same request
 * approves it, so the assistant never uses wording the owner hasn't approved.
 */
export async function updateKnowledge(ctx: RequestContext, params: RouteParams): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const id = parseId(params.id);
  const body = await readJson(ctx.req, updateSchema);
  const { db } = ctx.deps;
  const now = ctx.deps.now();
  const item = await findItem(db, owner.businessId, id);

  const next = { kind: body.kind ?? item.kind, title: body.title ?? item.title, content: body.content ?? item.content };
  const textChanged = next.kind !== item.kind || next.title !== item.title || next.content !== item.content;
  const status: KnowledgeStatus = body.status ?? (textChanged ? 'draft' : item.status);
  if (status === 'approved') assertApprovedBudget(await approvedChars(db, owner.businessId, id), next.title.length + next.content.length);
  const stillApproved = status === 'approved' && item.status === 'approved' && !textChanged;

  const row = one(
    await db.query<KnowledgeRow>(
      `UPDATE knowledge_items
          SET kind = $3, title = $4, content = $5, status = $6,
              approved_at = $7, approved_by = $8, updated_at = $9
        WHERE business_id = $1 AND id = $2
        RETURNING *`,
      [
        owner.businessId,
        id,
        next.kind,
        next.title,
        next.content,
        status,
        status === 'approved' ? (stillApproved ? item.approved_at : now) : null,
        status === 'approved' ? owner.userId : null,
        now,
      ],
    ),
  );
  return json({ item: toDto(row) });
}

export async function deleteKnowledge(ctx: RequestContext, params: RouteParams): Promise<Response> {
  const owner = await requireBusinessOwner(ctx);
  const id = parseId(params.id);
  const result = await ctx.deps.db.query(`DELETE FROM knowledge_items WHERE business_id = $1 AND id = $2`, [owner.businessId, id]);
  if (!result.rowCount) throw new HttpError(404, 'not_found', 'Item not found.');
  return json({ ok: true });
}
