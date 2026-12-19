import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { HANDOFF_REASONS, REQUEST_TYPES, URGENCY_LEVELS, type RequestType, type Urgency } from '../../shared/domain.ts';
import { maybeOne, type Database } from '../db/client.ts';
import { normalisePhone } from '../phone.ts';

/**
 * The receptionist's tools. Each runs on the server, scoped to the conversation's own business.
 * The model never supplies IDs; it can only save details about the current conversation.
 */

const nullableString = (description: string) => ({ anyOf: [{ type: 'string' }, { type: 'null' }], description });

export const SAVE_ENQUIRY: Anthropic.Beta.BetaTool = {
  name: 'save_enquiry',
  description:
    "Save this customer's enquiry so the business's team can follow up. Call it as soon as you have the customer's name and phone number. Call it again only when the customer gives new or changed details: what you send is merged into the same enquiry and earlier details are kept, so use null for any field with nothing new. Only include details the customer actually gave. Don't use it to record a handover or a request to speak to someone; use request_human for that.",
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      customer_name: { type: 'string', description: 'The name the customer gave.' },
      phone: { type: 'string', description: 'The phone number exactly as the customer gave it, including any country code.' },
      email: nullableString('Email address, if the customer gave one; otherwise null.'),
      service: nullableString('The service or product the customer is interested in; otherwise null.'),
      preferred_time: nullableString("Preferred date and time for an appointment or callback, in the customer's words; otherwise null."),
      request_type: {
        type: 'string',
        enum: [...REQUEST_TYPES],
        description: 'What the customer wants the team to do. When adding details later, keep the type of their main request (for example an appointment).',
      },
      urgency: { type: 'string', enum: [...URGENCY_LEVELS], description: 'How soon the team should respond. Use "normal" unless the customer indicates otherwise.' },
      notes: nullableString('One or two sentences for the team summarising what the customer needs; otherwise null.'),
    },
    required: ['customer_name', 'phone', 'email', 'service', 'preferred_time', 'request_type', 'urgency', 'notes'],
    additionalProperties: false,
  },
};

export const REQUEST_HUMAN: Anthropic.Beta.BetaTool = {
  name: 'request_human',
  description:
    "Flag this conversation for a person from the team to take over. Use it when the customer asks for a person, when the matter is urgent, for complaints, for sensitive matters, or when you cannot help with what the customer needs. The handover's reason, urgency and summary are stored separately from the enquiry, so don't call save_enquiry again just to record the handover; call it only for contact or enquiry details that aren't saved yet.",
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      reason: { type: 'string', enum: [...HANDOFF_REASONS] },
      urgency: { type: 'string', enum: [...URGENCY_LEVELS] },
      summary: { type: 'string', description: 'What the team needs to know, in one to three sentences.' },
    },
    required: ['reason', 'urgency', 'summary'],
    additionalProperties: false,
  },
};

/** Declared once, in a fixed order: the tool list must not change during a conversation. */
export const RECEPTIONIST_TOOLS: Anthropic.Beta.BetaToolUnion[] = [SAVE_ENQUIRY, REQUEST_HUMAN];

// ---------- Validation ----------

const optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v ? v : null));

const saveEnquiryInput = z.object({
  customer_name: z.string().trim().min(1, 'The customer name is empty.').max(100),
  phone: z.string().transform((value, ctx) => {
    const phone = normalisePhone(value);
    if (!phone) {
      ctx.addIssue({ code: 'custom', message: 'This phone number does not look valid. Ask the customer to check it (Indian mobiles have 10 digits).' });
      return z.NEVER;
    }
    return phone;
  }),
  email: z
    .string()
    .trim()
    .max(254)
    .nullable()
    .transform((v) => (v ? v.toLowerCase() : null))
    .refine((v) => v === null || z.email().safeParse(v).success, 'This email address does not look valid. Ask the customer to check it, or leave it out.'),
  service: optional(200),
  preferred_time: optional(200),
  request_type: z.enum(REQUEST_TYPES),
  urgency: z.enum(URGENCY_LEVELS),
  notes: optional(1000),
});

const requestHumanInput = z.object({
  reason: z.enum(HANDOFF_REASONS),
  urgency: z.enum(URGENCY_LEVELS),
  summary: z.string().trim().min(1).max(1000),
});

// ---------- Lead merging ----------

export type LeadFields = {
  customer_name: string;
  phone: string;
  email: string | null;
  service: string | null;
  preferred_time: string | null;
  notes: string | null;
  request_type: RequestType;
  urgency: Urgency;
};

/** A later message may make a request more specific or more urgent, never less. */
const REQUEST_TYPE_RANK: Record<RequestType, number> = { other: 0, information: 1, callback: 2, quote: 3, appointment: 4 };
const URGENCY_RANK: Record<Urgency, number> = { low: 0, normal: 1, high: 2, urgent: 3 };

const comparable = (text: string) =>
  text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[\s.;,!]+$/, '')
    .trim();

/**
 * Adds text to a field without repeating or losing anything. New text that already appears is
 * skipped; new text that restates earlier parts and adds to them takes their place. If the result is
 * too long, middle parts go first, so the original and the newest stay. `list` fields (service,
 * preferred time) are joined with "; ", `sentences` fields (notes) as sentences.
 */
export function accumulate(existing: string | null, additions: (string | null | undefined)[], max: number, style: 'list' | 'sentences' = 'list'): string | null {
  const separator = style === 'list' ? '; ' : ' ';
  const tidy = (text: string) => (style === 'sentences' && !/[.!?…]$/.test(text) ? `${text}.` : text);
  let parts = existing
    ? existing
        .split(style === 'list' ? /;\s+/ : /(?<=[.!?…])\s+/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map(tidy)
    : [];
  for (const addition of additions) {
    if (!addition?.trim()) continue;
    const text = tidy(addition.trim());
    const key = comparable(text);
    if (parts.some((p) => comparable(p).includes(key))) continue;
    const covered = parts.flatMap((p, i) => (key.includes(comparable(p)) ? [i] : []));
    if (covered.length) parts = parts.flatMap((p, i) => (i === covered[0] ? [text] : covered.includes(i) ? [] : [p]));
    else parts.push(text);
  }
  while (parts.length > 2 && parts.join(separator).length > max) parts.splice(1, 1);
  const joined = parts.join(separator);
  return joined.length > max ? `${joined.slice(0, max - 1)}…` : joined || null;
}

/**
 * Merges a follow-up save into the conversation's existing lead so nothing useful is lost: the
 * original service, preferred time and notes are kept alongside new details, earlier contact details
 * are kept in the notes when they change, a shortened name never replaces a fuller one, and request
 * type and urgency only ever move up. (Handovers are stored on the conversation, not here.)
 */
/** True when every word of `b` appears in `a` ("Priya Raman" contains "priya"; "Tom" does not contain "Om"). */
const containsWords = (a: string, b: string) => {
  const words = comparable(a).split(' ');
  return comparable(b)
    .split(' ')
    .every((w) => words.includes(w));
};

export function mergeLead(existing: LeadFields | null, incoming: LeadFields): LeadFields {
  if (!existing) return incoming;
  const earlier: string[] = [];
  const name = containsWords(existing.customer_name, incoming.customer_name) ? existing.customer_name : incoming.customer_name;
  if (!containsWords(name, existing.customer_name)) earlier.push(`Earlier name given: ${existing.customer_name}`);
  if (incoming.phone !== existing.phone) earlier.push(`Earlier phone: ${existing.phone}`);
  if (incoming.email && existing.email && incoming.email !== existing.email) earlier.push(`Earlier email: ${existing.email}`);
  return {
    customer_name: name,
    phone: incoming.phone,
    email: incoming.email ?? existing.email,
    service: accumulate(existing.service, [incoming.service], 200),
    preferred_time: accumulate(existing.preferred_time, [incoming.preferred_time], 200),
    notes: accumulate(existing.notes, [incoming.notes, ...earlier], 1000, 'sentences'),
    request_type: REQUEST_TYPE_RANK[incoming.request_type] > REQUEST_TYPE_RANK[existing.request_type] ? incoming.request_type : existing.request_type,
    urgency: URGENCY_RANK[incoming.urgency] > URGENCY_RANK[existing.urgency] ? incoming.urgency : existing.urgency,
  };
}

// ---------- Execution ----------

export type ToolScope = {
  db: Database;
  businessId: string;
  conversationId: string;
  isTest: boolean;
  now: Date;
};

export type ToolEffect = { leadSaved?: boolean; handoffRequested?: boolean };

function result(toolUseId: string, payload: unknown, isError = false): Anthropic.Beta.BetaToolResultBlockParam {
  return { type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify(payload), ...(isError ? { is_error: true } : {}) };
}

/**
 * Validates a tool call and runs it. Invalid input is returned to the model as an error result
 * (so it can ask the customer again) rather than thrown.
 */
export async function executeTool(
  block: Pick<Anthropic.Beta.BetaToolUseBlockParam, 'id' | 'name' | 'input'>,
  scope: ToolScope,
): Promise<{ result: Anthropic.Beta.BetaToolResultBlockParam; effect: ToolEffect }> {
  if (block.name === 'save_enquiry') {
    const parsed = saveEnquiryInput.safeParse(block.input);
    if (!parsed.success) {
      return { result: result(block.id, { error: parsed.error.issues.map((i) => i.message).join(' ') }, true), effect: {} };
    }
    const { lead, inserted } = await scope.db.transaction(async (tx) => {
      const existing = maybeOne(
        await tx.query<LeadFields & { id: string }>(
          `SELECT id, customer_name, phone, email, service, preferred_time, notes, request_type, urgency
             FROM leads WHERE business_id = $1 AND conversation_id = $2 FOR UPDATE`,
          [scope.businessId, scope.conversationId],
        ),
      );
      const merged = mergeLead(existing ?? null, parsed.data);
      const values = [merged.customer_name, merged.phone, merged.email, merged.service, merged.preferred_time, merged.notes, merged.request_type, merged.urgency, scope.now];
      if (existing) {
        await tx.query(
          `UPDATE leads SET customer_name = $3, phone = $4, email = $5, service = $6, preferred_time = $7, notes = $8,
                            request_type = $9, urgency = $10, updated_at = $11
            WHERE business_id = $1 AND id = $2`,
          [scope.businessId, existing.id, ...values],
        );
      } else {
        await tx.query(
          `INSERT INTO leads (business_id, conversation_id, customer_name, phone, email, service, preferred_time,
                              notes, request_type, urgency, created_at, updated_at, is_test)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12)`,
          [scope.businessId, scope.conversationId, ...values, scope.isTest],
        );
      }
      return { lead: merged, inserted: !existing };
    });
    return {
      result: result(block.id, {
        status: inserted ? 'saved' : 'updated',
        phone_saved_as: lead.phone,
        // What is now on file, so the reply can confirm it accurately.
        on_file: { service: lead.service, preferred_time: lead.preferred_time, request_type: lead.request_type, urgency: lead.urgency },
        next_step: 'Confirm to the customer that the team will contact them.',
      }),
      effect: { leadSaved: true },
    };
  }

  if (block.name === 'request_human') {
    const parsed = requestHumanInput.safeParse(block.input);
    if (!parsed.success) {
      return { result: result(block.id, { error: 'Invalid request: give a reason, an urgency and a short summary.' }, true), effect: {} };
    }
    const input = parsed.data;
    await scope.db.query(
      `UPDATE conversations
          SET needs_human = true, handoff_reason = $3, handoff_urgency = $4, handoff_summary = $5,
              handoff_requested_at = $6, handoff_resolved_at = NULL
        WHERE business_id = $1 AND id = $2`,
      [scope.businessId, scope.conversationId, input.reason, input.urgency, input.summary, scope.now],
    );
    return {
      result: result(block.id, { status: 'flagged_for_team', next_step: 'Tell the customer a person from the team will follow up.' }),
      effect: { handoffRequested: true },
    };
  }

  return { result: result(block.id, { error: `Unknown tool: ${block.name}` }, true), effect: {} };
}
