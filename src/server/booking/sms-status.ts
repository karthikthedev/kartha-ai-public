/**
 * POST /api/sms/status/:id/:signature: Exotel's delivery report (StatusCallback) for one SMS.
 *
 * Exotel doesn't sign its reports (its docs suggest an IP allow-list from support instead), so each SMS is
 * given its own callback URL: the message id and an HMAC of it (KARTHA_HASH_SECRET). A URL can't be
 * guessed or made for another message, and the report must also carry that message's own SmsSid. The
 * message, and so the clinic, comes from the URL, never from the report's body. Answers 200 quickly for
 * every report it read (even a duplicate, a late one or a status it doesn't know), so Exotel stops
 * retrying; 404 for a URL or SmsSid that doesn't match; 503 for one it couldn't apply because the message
 * kept changing meanwhile (applyDeliveryReport, `conflict`).
 */
import { safeEqual } from '../security.ts';
import type { RequestContext } from '../context.ts';
import { HttpError, json, uuidParam, type RouteParams } from '../http.ts';
import { confirmationReported, retryDueSms } from './confirm.ts';
import { applyDeliveryReport, readDeliveryReport, smsCallbackSignature } from './sms-log.ts';

const MAX_BODY_BYTES = 8 * 1024;
const notFound = () => new HttpError(404, 'not_found', 'Not found.');

/** The report's fields, from a form-encoded body (as the Send SMS reference says) or JSON (as the Webhooks page shows). */
async function reportFields(req: Request): Promise<Record<string, string>> {
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large', 'The request is too large.');
  const fields: Record<string, string> = {};
  const type = req.headers.get('content-type') ?? '';
  if (/^multipart\/form-data\b/i.test(type)) {
    // Not what Exotel documents, but its format is unverified until the first live report: read it too.
    let form: FormData;
    try {
      form = await new Response(text, { headers: { 'content-type': type } }).formData();
    } catch {
      throw new HttpError(400, 'invalid_request', 'The form could not be read.');
    }
    for (const [key, value] of form) if (typeof value === 'string') fields[key] = value;
  } else if (/^application\/json\b/i.test(type)) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new HttpError(400, 'invalid_json', 'The request body is not valid JSON.');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'invalid_request', 'Expected an object.');
    for (const [key, value] of Object.entries(data)) if (typeof value === 'string' || typeof value === 'number') fields[key] = String(value);
  } else {
    for (const [key, value] of new URLSearchParams(text)) fields[key] = value;
  }
  return fields;
}

export async function smsStatusCallback(ctx: RequestContext, params: RouteParams): Promise<Response> {
  const id = uuidParam.safeParse(params.id);
  if (!id.success || !/^[0-9a-f]{32}$/.test(params.signature ?? '') || !safeEqual(params.signature, smsCallbackSignature(ctx.deps.config.hashSecret, id.data))) throw notFound();
  const report = readDeliveryReport(await reportFields(ctx.req));
  if (report === 'no_sid') throw new HttpError(400, 'invalid_request', 'SmsSid is missing.');
  if (report === 'unknown_status') {
    console.warn(`[sms] ${id.data} delivery report with a status Kartha doesn't know; ignored`);
    return json({ ok: true });
  }
  const { result, target } = await applyDeliveryReport(ctx.deps, id.data, report);
  if (result === 'not_found') throw notFound();
  if (result === 'sid_mismatch') {
    console.warn(`[sms] ${id.data} delivery report for a different SmsSid; refused`);
    throw notFound();
  }
  if (result === 'conflict') {
    // Never "ok" for a report that wasn't applied: a 503 lets Exotel send it again, if it does.
    console.warn(`[sms] ${id.data} delivery report not applied: the message changed while it was being applied, twice; answered 503`);
    throw new HttpError(503, 'report_conflict', 'The delivery report could not be applied yet. Please send it again.', { headers: { 'Retry-After': '5' } });
  }
  if (result === 'updated' && target) {
    console.info(`[sms] ${id.data} ${report.outcome}${report.detail ? ` (${report.detail}${report.code ? ` ${report.code}` : ''})` : ''}`);
    await confirmationReported(ctx.deps, target, report);
  }
  // Due retries go now: delivery reports are the steadiest traffic this endpoint sees.
  ctx.defer(async () => {
    await retryDueSms(ctx.deps);
  });
  return json({ ok: true });
}
