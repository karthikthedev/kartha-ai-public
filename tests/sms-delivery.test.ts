/**
 * Booking SMS records, Exotel delivery reports (StatusCallback), retries and the mock provider. Every SMS
 * here goes to the scripted fake Exotel or the mock: nothing reaches a real provider.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { bookingSmsText, queueBookingConfirmation, recordOnBooking, retryDueSms } from '../src/server/booking/confirm.ts';
import {
  applyDeliveryReport,
  claimAfterCall,
  createSmsRecord,
  readDeliveryReport,
  recordAttempt,
  smsCallbackSignature,
  SMS_AFTER_CALL_MISSING,
  SMS_SEND_BY_MISSING,
  SMS_TABLE_MISSING,
  SMS_UNCONFIRMED_MISSING,
  stillWaiting,
} from '../src/server/booking/sms-log.ts';
import { createApp } from '../src/server/app.ts';
import type { Database, Queryable } from '../src/server/db/client.ts';
import { alignBookingSms, loadBookingSmsSettings, loadNotifyConfig, taggedBookingTemplate } from '../src/server/config.ts';
import { smsParts } from '../src/server/notify/dlt.ts';
import { createNotifier } from '../src/server/notify/index.ts';
import { createBookingSmsSender, createMockBookingSmsSender } from '../src/server/notify/sms.ts';
import { SMS_TEMPLATES } from '../src/server/notify/sms-templates.ts';
import type { Accepted } from '../src/server/notify/types.ts';
import { createTestApp, ORIGIN, type TestApp } from './helpers/app.ts';
import { createClinic, ist, phoneCall, type TestClinic } from './helpers/booking.ts';
import { connectionError, TEST_NOTIFY_CONFIG, timeoutError } from './helpers/fake-notify.ts';

let app: TestApp;
let clock = ist('2026-10-15 18:05');
beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
});
afterEach(async () => {
  await app.settle();
});
afterAll(async () => {
  await app?.stop();
});

type SmsRow = {
  id: string;
  business_id: string;
  appointment_id: string | null;
  kind: string;
  to_phone: string;
  provider: string;
  provider_ref: string | null;
  status: string;
  attempts: number;
  error: string | null;
  provider_status: string | null;
  provider_code: number | null;
  sent_at: Date | null;
  delivered_at: Date | null;
  failed_at: Date | null;
  next_attempt_at: Date | null;
};

async function smsRows(clinic: TestClinic): Promise<SmsRow[]> {
  return (await app.t.db.query<SmsRow>(`SELECT * FROM sms_messages WHERE business_id = $1 ORDER BY created_at, id`, [clinic.businessId])).rows;
}

async function bookingSms(clinic: TestClinic) {
  return (await app.t.db.query<{ id: string; sms_status: string | null; sms_ref: string | null }>(`SELECT id, sms_status, sms_ref FROM appointments WHERE business_id = $1 ORDER BY created_at`, [clinic.businessId])).rows;
}

/** Books a token by phone (English, the first doctor, the offered token) and runs the deferred SMS send. */
async function book(clinic: TestClinic, from: string) {
  await phoneCall(app, clinic, ['1', '1', ''], from);
  await app.settle();
}

/** Posts a delivery report as Exotel would: form-encoded by default, to the test app or to `handler`. */
function report(path: string, fields: Record<string, string | number>, as: 'form' | 'json' = 'form', handler = app.handler) {
  const body = as === 'json' ? JSON.stringify(fields) : new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)])).toString();
  return handler(
    new Request(`${ORIGIN}${path}`, { method: 'POST', headers: { 'content-type': as === 'json' ? 'application/json' : 'application/x-www-form-urlencoded' }, body }),
  );
}

const callbackPath = (id: string) => `/api/sms/status/${id}/${smsCallbackSignature(app.config.hashSecret, id)}`;

/** Runs with console.warn and console.error captured; returns what was logged. */
async function quietly(run: () => Promise<unknown>): Promise<string> {
  const { warn, error } = console;
  const lines: string[] = [];
  console.warn = console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    await run();
  } finally {
    Object.assign(console, { warn, error });
  }
  return lines.join('\n');
}

/** The test database, failing the first query that `match` picks, as if the connection dropped right there. */
function failingOnce(match: (text: string, values: unknown[] | undefined) => boolean): Database {
  let armed = true;
  const guard = (q: Queryable): Queryable => ({
    query: ((text: string, values?: unknown[]) => {
      if (armed && match(text, values)) {
        armed = false;
        return Promise.reject(new Error('connection lost'));
      }
      return q.query(text, values);
    }) as Queryable['query'],
  });
  const db = app.t.db as Database;
  return { ...guard(db), transaction: (fn) => db.transaction((tx) => fn(guard(tx))), close: () => db.close() };
}

describe('booking SMS records', () => {
  it('records the confirmation and asks Exotel for a delivery report at its own signed URL', async () => {
    const clinic = await createClinic(app.t.db, { name: 'Record Clinic' });
    const from = '+919845100001';
    await book(clinic, from);

    const [row] = await smsRows(clinic);
    const [booking] = await bookingSms(clinic);
    expect(row).toMatchObject({ appointment_id: booking.id, kind: 'booking_confirmation', to_phone: from, provider: 'exotel', status: 'accepted', attempts: 1, error: null });
    expect(row.provider_ref).toMatch(/^sms_test_/);
    expect(row.sent_at).toEqual(clock);
    expect(booking).toMatchObject({ sms_status: 'accepted', sms_ref: row.provider_ref });

    const sent = app.sms.to(from);
    expect(sent).toHaveLength(1);
    expect(sent[0].form.get('StatusCallback')).toBe(`https://kartha.test${callbackPath(row.id)}`);
    expect(sent[0].form.get('StatusCallback')).toMatch(/^https:\/\/kartha\.test\/api\/sms\/status\/[0-9a-f-]{36}\/[0-9a-f]{32}$/);
  });

  it('points delivery reports at APP_URL only when it is a public https address', () => {
    const env = {
      EXOTEL_ACCOUNT_SID: 'kartha_test',
      EXOTEL_API_KEY: 'exotel-key',
      EXOTEL_API_TOKEN: 'exotel-token',
      EXOTEL_SMS_FROM: 'KARTHA',
      EXOTEL_DLT_ENTITY_ID: '1101000000000000001',
      EXOTEL_DLT_BOOKING_TEMPLATE_ID: '1107000000000000002',
      EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: taggedBookingTemplate(TEST_NOTIFY_CONFIG.bookingSms!.message),
      EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: 'service_implicit',
    };
    const base = (appUrl?: string) => loadBookingSmsSettings((name) => ({ ...env, ...(appUrl ? { APP_URL: appUrl } : {}) })[name]).config?.statusCallbackBase;
    expect(base('https://kartha.example/')).toBe('https://kartha.example');
    expect(base('http://localhost:4321')).toBeNull();
    expect(base()).toBeNull();
  });

  it('sends no StatusCallback without a public https address', async () => {
    const clinic = await createClinic(app.t.db, { name: 'No Callback Clinic' });
    const notify = { ...app.config.notify, bookingSms: { ...app.config.notify.bookingSms!, statusCallbackBase: null } };
    const handler = app.withConfig({ notify });
    const from = '+919845100002';
    await phoneCall({ ...app, handler }, clinic, ['1', '1', ''], from);
    await app.settle();
    expect(app.sms.to(from)[0].form.has('StatusCallback')).toBe(false);
    expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'accepted' })]);
  });

  it('records no SMS for a landline or while booking SMS is off', async () => {
    const clinic = await createClinic(app.t.db, { name: 'Skipped Clinic' });
    await book(clinic, '+911123456789');
    const off = app.withConfig({ notify: { ...app.config.notify, bookingSms: null, bookingSmsEnabled: false } });
    await phoneCall({ ...app, handler: off }, clinic, ['1', '1', ''], '+919845100003');
    await app.settle();
    expect(await smsRows(clinic)).toEqual([]);
    expect((await bookingSms(clinic)).map((b) => b.sms_status)).toEqual(['skipped', 'skipped']);
  });

  it("logs each confirmation's wait, the end of its call and Exotel's answer by appointment and message id, never the number or the text", async () => {
    const clinic = await createClinic(app.t.db, { name: 'Logged Clinic' });
    const from = '+919845100005';
    const info = console.info;
    const logged: string[] = [];
    console.info = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    try {
      await book(clinic, from);
    } finally {
      console.info = info;
    }
    const [row] = await smsRows(clinic);
    const [booking] = await bookingSms(clinic);
    expect(logged).toEqual([
      `[booking] SMS confirmation for appointment ${booking.id} waits for the call to end (message ${row.id})`,
      `[booking] the call for appointment ${booking.id} has ended (Exotel: completed, found by the read-back check); sending its SMS confirmation, message ${row.id}`,
      `[booking] SMS confirmation accepted by Exotel (not yet delivered) for appointment ${booking.id}, message ${row.id}`,
    ]);
    expect(logged.join('\n')).not.toContain(from.slice(3));
    expect(logged.join('\n')).not.toContain('Logged Clinic');
  });

  it('names a missing sms_messages table, or its missing after-call columns, on /api/health once booking SMS is set up, so the database is migrated before switching on', async () => {
    const bookingSmsHealth = async (handler = app.handler) => (await (await handler(new Request(`${ORIGIN}/api/health`))).json()).notify.bookingSms;
    const notSetUp = app.withConfig({ notify: { ...app.config.notify, bookingSms: null, bookingSmsEnabled: false, bookingSmsConfigured: false } });
    const setUpButOff = app.withConfig({ notify: { ...app.config.notify, bookingSms: null, bookingSmsEnabled: false } });
    expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true });
    await app.t.db.query(`ALTER TABLE sms_messages RENAME TO sms_messages_hidden`);
    try {
      // A database still at migration 0005, as production was on 13 Nov 2026.
      expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true, problems: [SMS_TABLE_MISSING] });
      expect(await bookingSmsHealth(setUpButOff)).toEqual({ enabled: false, configured: true, problems: [SMS_TABLE_MISSING] });
      // Before anyone sets booking SMS up there is nothing to say, and the rest of the app is healthy either way.
      expect(await bookingSmsHealth(notSetUp)).toEqual({ enabled: false, configured: false, missing: [] });
      const res = await app.handler(new Request(`${ORIGIN}/api/health`));
      expect(res.status).toBe(200);
      expect((await res.json()).ok).toBe(true);
    } finally {
      await app.t.db.query(`ALTER TABLE sms_messages_hidden RENAME TO sms_messages`);
    }
    expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true });
    // A database migrated to 0006 but not 0007: the table is there, but it can't hold a confirmation that
    // waits for the end of its call, so every booking SMS would fail to record.
    await app.t.db.query(`ALTER TABLE sms_messages RENAME COLUMN call_ended_at TO call_ended_at_hidden`);
    try {
      expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true, problems: [SMS_AFTER_CALL_MISSING] });
      expect(await bookingSmsHealth(setUpButOff)).toEqual({ enabled: false, configured: true, problems: [SMS_AFTER_CALL_MISSING] });
      expect(await bookingSmsHealth(notSetUp)).toEqual({ enabled: false, configured: false, missing: [] });
    } finally {
      await app.t.db.query(`ALTER TABLE sms_messages RENAME COLUMN call_ended_at_hidden TO call_ended_at`);
    }
    expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true });
    // A database migrated to 0007 but not 0008: no message can hold the time it may last be sent.
    await app.t.db.query(`ALTER TABLE sms_messages RENAME COLUMN send_by TO send_by_hidden`);
    try {
      expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true, problems: [SMS_SEND_BY_MISSING] });
      expect(await bookingSmsHealth(setUpButOff)).toEqual({ enabled: false, configured: true, problems: [SMS_SEND_BY_MISSING] });
      expect(await bookingSmsHealth(notSetUp)).toEqual({ enabled: false, configured: false, missing: [] });
    } finally {
      await app.t.db.query(`ALTER TABLE sms_messages RENAME COLUMN send_by_hidden TO send_by`);
    }
    expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true });
    // A database migrated to 0008 but not 0009: its status rule has no `unconfirmed`, so an SMS whose answer
    // from Exotel never came couldn't be recorded as such and would stay `sending`.
    const statusRule = async (statuses: string[]) => {
      await app.t.db.query(`ALTER TABLE sms_messages DROP CONSTRAINT sms_messages_status_check`);
      await app.t.db.query(`ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_status_check CHECK (status IN (${statuses.map((s) => `'${s}'`).join(', ')})) NOT VALID`);
    };
    await statusRule(['waiting', 'sending', 'retry', 'accepted', 'delivered', 'failed']);
    try {
      expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true, problems: [SMS_UNCONFIRMED_MISSING] });
      expect(await bookingSmsHealth(setUpButOff)).toEqual({ enabled: false, configured: true, problems: [SMS_UNCONFIRMED_MISSING] });
      expect(await bookingSmsHealth(notSetUp)).toEqual({ enabled: false, configured: false, missing: [] });
    } finally {
      await statusRule(['waiting', 'sending', 'retry', 'accepted', 'delivered', 'failed', 'unconfirmed']);
    }
    expect(await bookingSmsHealth()).toEqual({ enabled: true, configured: true });
  });

  it('never sends or records a second confirmation for the same booking', async () => {
    const clinic = await createClinic(app.t.db, { name: 'Once Clinic' });
    const from = '+919845100004';
    await book(clinic, from);
    const [booking] = await bookingSms(clinic);
    expect(await queueBookingConfirmation(app.deps, clinic.businessId, booking.id)).toBeNull();
    // Even with the booking's claim cleared, the unique index refuses a second row: nothing is sent, and
    // the booking keeps the outcome it had.
    await app.t.db.query(`UPDATE appointments SET confirmation_started_at = NULL WHERE id = $1`, [booking.id]);
    expect(await queueBookingConfirmation(app.deps, clinic.businessId, booking.id)).toBeNull();
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRows(clinic)).toHaveLength(1);
    expect(await bookingSms(clinic)).toEqual([booking]);
  });
});

describe('delivery reports (StatusCallback)', () => {
  async function sentSms(name: string, from: string) {
    const clinic = await createClinic(app.t.db, { name });
    await book(clinic, from);
    const [row] = await smsRows(clinic);
    return { clinic, row };
  }

  it("marks a delivered report, ignores a duplicate and a late earlier status, and keeps the booking's status", async () => {
    const { clinic, row } = await sentSms('Delivered Clinic', '+919845100011');
    clock = ist('2026-10-15 18:06');
    const delivered = { SmsSid: row.provider_ref!, To: '+919845100011', Status: 'sent', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20005', SmsUnits: '1', DateSent: '2026-10-15 18:06:01' };
    const res = await report(callbackPath(row.id), delivered);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const [after] = await smsRows(clinic);
    expect(after).toMatchObject({ status: 'delivered', provider_status: 'DELIVERED_TO_HANDSET', provider_code: 20005, error: null });
    expect(after.delivered_at).toEqual(ist('2026-10-15 18:06'));

    // Exotel retries and may send duplicates; an earlier status can arrive late.
    clock = ist('2026-10-15 18:07');
    expect((await report(callbackPath(row.id), delivered)).status).toBe(200);
    expect((await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'submitted', DetailedStatus: 'PENDING_ON_OPERATOR', DetailedStatusCode: '21020' })).status).toBe(200);
    expect((await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'failed', DetailedStatus: 'FAILED_EXPIRED', DetailedStatusCode: '23050' })).status).toBe(200);
    expect((await smsRows(clinic))[0]).toEqual(after);
    expect((await bookingSms(clinic))[0].sms_status).toBe('accepted');
  });

  it('takes a report in progress, then delivery to the operator, then to the handset', async () => {
    const { clinic, row } = await sentSms('Operator Clinic', '+919845100012');
    await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'submitted', DetailedStatus: 'PENDING_ON_OPERATOR', DetailedStatusCode: '21020' });
    // Already accepted: a report still in progress changes nothing (statuses only move forward).
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'accepted', provider_status: null, provider_code: null });
    await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'sent', DetailedStatus: 'DELIVERED_TO_OPERATOR', DetailedStatusCode: '20006' });
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'delivered', provider_status: 'DELIVERED_TO_OPERATOR' });
    await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'sent', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20005' });
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'delivered', provider_status: 'DELIVERED_TO_HANDSET', provider_code: 20005 });
  });

  it("reads the JSON form of the report too (Exotel's Webhooks page example)", async () => {
    const { clinic, row } = await sentSms('Json Clinic', '+919845100013');
    const res = await report(callbackPath(row.id), { SmsSid: row.provider_ref!, To: '+919845100013', From: 'KARTHA', Status: 'DELIVERED_TO_HANDSET', ExoStatusCode: 20005, DateUpdated: '2026-10-15 18:06:00' }, 'json');
    expect(res.status).toBe(200);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'delivered', provider_status: 'DELIVERED_TO_HANDSET', provider_code: 20005 });
  });

  it('records a DLT failure on the SMS and on the booking, which stands', async () => {
    const { clinic, row } = await sentSms('Dlt Clinic', '+919845100014');
    await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'failed', DetailedStatus: 'TEMPLATE_BLOCKED_BY_DLT', DetailedStatusCode: '23082' });
    const [after] = await smsRows(clinic);
    expect(after).toMatchObject({ status: 'failed', error: 'TEMPLATE_BLOCKED_BY_DLT', provider_code: 23082 });
    expect(after.failed_at).toEqual(clock);
    const [booking] = (await app.t.db.query(`SELECT status, sms_status FROM appointments WHERE business_id = $1`, [clinic.businessId])).rows;
    expect(booking).toEqual({ status: 'booked', sms_status: 'failed' });
    // A failed-dnd status without a code is a failure too.
    expect(readDeliveryReport({ SmsSid: 'x', Status: 'failed-dnd' })).toMatchObject({ outcome: 'failed' });
  });

  it("refuses a URL that isn't signed for that SMS, and a report for another SmsSid, leaving every SMS as it was", async () => {
    const a = await sentSms('Report Clinic A', '+919845100015');
    const b = await sentSms('Report Clinic B', '+919845100016');
    const delivered = (sid: string) => ({ SmsSid: sid, Status: 'sent', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20005' });
    const sigA = smsCallbackSignature(app.config.hashSecret, a.row.id);
    const sigB = smsCallbackSignature(app.config.hashSecret, b.row.id);
    for (const path of [
      `/api/sms/status/${a.row.id}/${sigB}`, // B's signature on A's id
      `/api/sms/status/${a.row.id}/${'0'.repeat(32)}`,
      `/api/sms/status/${a.row.id}/${sigA.toUpperCase()}`,
      `/api/sms/status/${a.row.id}`,
      `/api/sms/status/not-a-uuid/${sigA}`,
    ]) {
      expect((await report(path, delivered(a.row.provider_ref!))).status, path).toBe(404);
    }
    // A's own URL, but B's SmsSid: refused, so one clinic's report can never change another clinic's SMS.
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect((await report(callbackPath(a.row.id), delivered(b.row.provider_ref!))).status).toBe(404);
    } finally {
      console.warn = warn;
    }
    // A signed URL for an SMS that doesn't exist.
    expect((await report(callbackPath('00000000-0000-4000-8000-000000000000'), delivered('sms_none'))).status).toBe(404);
    // No SmsSid at all.
    expect((await report(callbackPath(a.row.id), { Status: 'sent' })).status).toBe(400);
    expect((await smsRows(a.clinic))[0]).toEqual(a.row);
    expect((await smsRows(b.clinic))[0]).toEqual(b.row);
    // GET isn't a report.
    expect((await app.handler(new Request(`${ORIGIN}${callbackPath(a.row.id)}`))).status).toBe(405);
  });

  it("answers 200 to a status it doesn't know, and changes nothing", async () => {
    const { clinic, row } = await sentSms('Unknown Status Clinic', '+919845100017');
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(' '));
    try {
      expect((await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'mystery', DetailedStatusCode: '99999' })).status).toBe(200);
    } finally {
      console.warn = warn;
    }
    expect((await smsRows(clinic))[0]).toEqual(row);
    expect(warnings.join('\n')).not.toContain('9845100017');
  });

  it('reads a multipart form too', async () => {
    const { clinic, row } = await sentSms('Multipart Clinic', '+919845100019');
    const form = new FormData();
    form.set('SmsSid', row.provider_ref!);
    form.set('Status', 'sent');
    form.set('DetailedStatusCode', '20005');
    const res = await app.handler(new Request(`${ORIGIN}${callbackPath(row.id)}`, { method: 'POST', body: form }));
    expect(res.status).toBe(200);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'delivered', provider_code: 20005 });
  });

  it("fills in the booking's outcome from a report when the send was cut off before recording it, and never undoes failed", async () => {
    const { clinic, row } = await sentSms('Cut Off Clinic', '+919845100020');
    // As if the function stopped after Exotel accepted the SMS but before anything was written back.
    await app.t.db.query(`UPDATE sms_messages SET status = 'sending', provider_ref = NULL, sent_at = NULL WHERE id = $1`, [row.id]);
    await app.t.db.query(`UPDATE appointments SET sms_status = NULL, sms_ref = NULL WHERE business_id = $1`, [clinic.businessId]);
    await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'sent', DetailedStatusCode: '20005' });
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'delivered', provider_ref: row.provider_ref });
    expect((await bookingSms(clinic))[0]).toMatchObject({ sms_status: 'accepted', sms_ref: row.provider_ref });

    const failed = await sentSms('Failed Stays Clinic', '+919845100029');
    await app.t.db.query(`UPDATE appointments SET sms_status = 'failed' WHERE business_id = $1`, [failed.clinic.businessId]);
    await report(callbackPath(failed.row.id), { SmsSid: failed.row.provider_ref!, Status: 'sent', DetailedStatusCode: '20005' });
    expect((await bookingSms(failed.clinic))[0].sms_status).toBe('failed');
  });

  it('takes a report that arrives before the send was recorded, and the send never undoes it', async () => {
    const clinic = await createClinic(app.t.db, { name: 'Race Clinic' });
    const record = (await createSmsRecord(app.deps, { businessId: clinic.businessId, appointmentId: null, kind: 'booking_confirmation', to: '+919845100018', provider: 'exotel' }))!;
    const early = await applyDeliveryReport(app.deps, record.id, { sid: 'sms_race_1', outcome: 'delivered', detail: 'DELIVERED_TO_HANDSET', code: 20005 });
    expect(early.result).toBe('updated');
    expect(await recordAttempt(app.deps, record, { ok: true, id: 'sms_race_1' })).toMatchObject({ status: 'delivered' });
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'delivered', provider_ref: 'sms_race_1' });
  });

  it('reads both forms of every Exotel status, deciding by the numeric code first', () => {
    const outcome = (fields: Record<string, string>) => {
      const r = readDeliveryReport({ SmsSid: 'sid', ...fields });
      return typeof r === 'string' ? r : r.outcome;
    };
    expect(outcome({ Status: 'queued' })).toBe('accepted');
    expect(outcome({ Status: 'sending' })).toBe('accepted');
    expect(outcome({ Status: 'submitted' })).toBe('accepted');
    expect(outcome({ Status: 'sent' })).toBe('delivered');
    expect(outcome({ Status: 'failed' })).toBe('failed');
    expect(outcome({ Status: 'DELIVERED_TO_OPERATOR' })).toBe('delivered');
    expect(outcome({ Status: 'SENDER_BLOCKED_BY_DLT' })).toBe('failed');
    expect(outcome({ Status: 'DLT_TEMPLATE_DOES_NOT_MATCH' })).toBe('failed');
    expect(outcome({ Status: 'PENDING_TO_OPERATOR' })).toBe('accepted');
    expect(outcome({ Status: 'sent', DetailedStatusCode: '23083' })).toBe('failed'); // the code wins
    expect(outcome({ ExoStatusCode: '20006' })).toBe('delivered');
    expect(outcome({ Status: 'something-new' })).toBe('unknown_status');
    expect(outcome({ Status: 'sent; DROP TABLE' })).toBe('unknown_status');
    expect(readDeliveryReport({ Status: 'sent' })).toBe('no_sid');
  });
});

describe('delivery reports racing the send', () => {
  /**
   * A booking whose confirmation has just been claimed for sending, as a check does once Exotel reports the
   * call over: its message is `sending`, Exotel is being asked, and its answer isn't recorded yet.
   */
  async function beingSent(name: string, from: string) {
    const clinic = await createClinic(app.t.db, { name });
    await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    const [row] = await smsRows(clinic);
    const waiting = await stillWaiting(app.deps, row.id);
    const record = waiting && (await claimAfterCall(app.deps, waiting, { via: 'scheduled', status: 'completed', endTime: '2026-10-15 18:07:00' }));
    if (!record) throw new Error('the confirmation could not be claimed');
    expect(record).toMatchObject({ id: row.id, attempts: 1 });
    return { clinic, record };
  }

  /**
   * The test database, running each of `meanwhile` in turn just before a delivery report's update of
   * message `id` reaches it: as if the send's answer, or another report, was recorded between the report's
   * read of the message and its update.
   */
  function racingDb(id: string, meanwhile: (() => Promise<unknown>)[]): Database {
    const db = app.t.db as Database;
    const guard = (q: Queryable): Queryable => ({
      query: (async (text: string, values?: unknown[]) => {
        if (/SET status = \$4, provider_ref = coalesce\(provider_ref, \$3\)/.test(text) && values?.[0] === id) await meanwhile.shift()?.();
        return q.query(text, values);
      }) as Queryable['query'],
    });
    return { ...guard(db), transaction: (fn) => db.transaction((tx) => fn(guard(tx))), close: () => db.close() };
  }

  /** A handler whose database races the report (racingDb); `left()` says how many changes haven't happened yet. */
  function racing(id: string, meanwhile: (() => Promise<unknown>)[]) {
    const queue = [...meanwhile];
    return { handler: createApp({ ...app.deps, db: racingDb(id, queue) }), left: () => queue.length };
  }

  it("re-reads a message that the send's answer changed while a report was being applied, and applies the report once more: delivered or failed", async () => {
    const bystander = await createClinic(app.t.db, { name: 'Race Bystander Clinic' });
    await book(bystander, '+919845100069');
    const before = await smsRows(bystander);
    const cases: { label: string; answer: Accepted; sid: string; code: string; sms: string; booking: string }[] = [
      { label: 'delivered, racing an accepted answer', answer: { ok: true, id: 'sms_race_a' }, sid: 'sms_race_a', code: '20005', sms: 'delivered', booking: 'accepted' },
      { label: 'failed, racing an accepted answer', answer: { ok: true, id: 'sms_race_b' }, sid: 'sms_race_b', code: '23082', sms: 'failed', booking: 'failed' },
      { label: 'delivered, racing a timeout', answer: { ok: false, reason: 'timeout', uncertain: true }, sid: 'sms_race_c', code: '20005', sms: 'delivered', booking: 'accepted' },
      { label: 'failed, racing an HTTP 500', answer: { ok: false, reason: 'http_500', uncertain: true }, sid: 'sms_race_d', code: '23082', sms: 'failed', booking: 'failed' },
    ];
    for (const [i, c] of cases.entries()) {
      const { clinic, record } = await beingSent(`Report Race Clinic ${i}`, `+9198451001${70 + i}`);
      const race = racing(record.id, [() => recordAttempt(app.deps, record, c.answer)]);
      const res = await report(callbackPath(record.id), { SmsSid: c.sid, DetailedStatusCode: c.code }, 'form', race.handler);
      expect(res.status, c.label).toBe(200);
      expect(race.left(), c.label).toBe(0); // the send's answer did land in between
      const [row] = await smsRows(clinic);
      expect(row, c.label).toMatchObject({ status: c.sms, provider_ref: c.sid, provider_code: Number(c.code), attempts: 1 });
      if (c.sms === 'delivered') expect(row, c.label).toMatchObject({ error: null, failed_at: null });
      expect((await bookingSms(clinic))[0], c.label).toMatchObject({ sms_status: c.booking });
    }
    // Another clinic's SMS never moved.
    expect(await smsRows(bystander)).toEqual(before);
  });

  it('never lets a report overwrite a final status that another report recorded meanwhile', async () => {
    const { clinic, record } = await beingSent('Report Final Clinic', '+919845100074');
    await recordAttempt(app.deps, record, { ok: true, id: 'sms_final' });
    // A "failed" report lands between the "delivered" report's read and its update.
    const race = racing(record.id, [() => report(callbackPath(record.id), { SmsSid: 'sms_final', DetailedStatusCode: '23050' })]);
    expect((await report(callbackPath(record.id), { SmsSid: 'sms_final', DetailedStatusCode: '20005' }, 'form', race.handler)).status).toBe(200);
    expect(race.left()).toBe(0);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'failed', provider_code: 23050 });
    expect((await bookingSms(clinic))[0].sms_status).toBe('failed');
  });

  it('refuses a report whose SmsSid differs from the one the send recorded meanwhile, and changes nothing', async () => {
    const { clinic, record } = await beingSent('Report Rebound Clinic', '+919845100076');
    const race = racing(record.id, [() => recordAttempt(app.deps, record, { ok: true, id: 'sms_the_real_one' })]);
    let status = 0;
    const logged = await quietly(async () => void (status = (await report(callbackPath(record.id), { SmsSid: 'sms_another_message', DetailedStatusCode: '23082' }, 'form', race.handler)).status));
    expect(status).toBe(404);
    expect(logged).toContain(`[sms] ${record.id} delivery report for a different SmsSid; refused`);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'accepted', provider_ref: 'sms_the_real_one', provider_code: null });
    expect((await bookingSms(clinic))[0].sms_status).toBeNull();
  });

  it('answers 503 to a report it could not apply because the message changed twice, so Exotel may send it again, which then applies', async () => {
    const { clinic, record } = await beingSent('Report Conflict Clinic', '+919845100077');
    const race = racing(record.id, [
      () => recordAttempt(app.deps, record, { ok: false, reason: 'timeout', uncertain: true }),
      () => applyDeliveryReport(app.deps, record.id, { sid: 'sms_busy', outcome: 'accepted', detail: 'PENDING_ON_OPERATOR', code: 21020 }),
    ]);
    let res: Response | undefined;
    const logged = await quietly(async () => void (res = await report(callbackPath(record.id), { SmsSid: 'sms_busy', DetailedStatusCode: '20005' }, 'form', race.handler)));
    expect(res?.status).toBe(503);
    expect(res?.headers.get('retry-after')).toBe('5');
    expect(logged).toContain(`[sms] ${record.id} delivery report not applied: the message changed while it was being applied, twice; answered 503`);
    expect(race.left()).toBe(0);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'accepted', provider_ref: 'sms_busy' });
    // Exotel sends the report again: it applies.
    expect((await report(callbackPath(record.id), { SmsSid: 'sms_busy', DetailedStatusCode: '20005' })).status).toBe(200);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'delivered', provider_ref: 'sms_busy', provider_code: 20005 });
    expect((await bookingSms(clinic))[0]).toMatchObject({ sms_status: 'accepted', sms_ref: 'sms_busy' });
  });

  it("keeps a report that came in while the send was waiting for Exotel's answer, whether that answer then times out or is an HTTP 500", async () => {
    const cases = [
      { answer: 'timeout', code: '20005', from: '+919845100078', sms: 'delivered', booking: 'accepted' },
      { answer: 'http_500', code: '23082', from: '+919845100079', sms: 'failed', booking: 'failed' },
    ] as const;
    for (const c of cases) {
      clock = ist('2026-10-15 18:05');
      const clinic = await createClinic(app.t.db, { name: `Mid Send Report Clinic ${c.answer}` });
      const requests: string[] = [];
      const network: typeof fetch = async (input, init) => {
        if (String(input).includes('/Calls/')) return app.sms.fetch(input, init); // Call Details: the call is over
        requests.push(String(input));
        // Exotel took it, and its report arrives before its answer to the send does.
        const callback = new URL(new URLSearchParams(String(init?.body)).get('StatusCallback') ?? '');
        expect((await report(callback.pathname, { SmsSid: `sms_mid_${c.answer}`, DetailedStatusCode: c.code })).status, c.answer).toBe(200);
        if (c.answer === 'timeout') throw timeoutError();
        return new Response('{}', { status: 500 });
      };
      const deps = { ...app.deps, notify: createNotifier(app.config.notify, network) };
      await phoneCall({ ...app, handler: createApp(deps) }, clinic, ['1', '1', ''], c.from);
      const logged = await quietly(() => app.settle());
      const [row] = await smsRows(clinic);
      const [booked] = await bookingSms(clinic);
      expect(row, c.answer).toMatchObject({ status: c.sms, provider_ref: `sms_mid_${c.answer}`, provider_code: Number(c.code), attempts: 1 });
      expect(booked, c.answer).toMatchObject({ sms_status: c.booking, sms_ref: c.booking === 'accepted' ? `sms_mid_${c.answer}` : null });
      // The report says more than the lost answer, so the log says what the report said.
      if (c.sms === 'failed') expect(logged, c.answer).toContain(`SMS ${row.id} for appointment ${booked.id} failed: Exotel took it, and its delivery report says it wasn't delivered`);
      expect(logged, c.answer).not.toContain("doesn't show whether it took the SMS");
      // Never sent again.
      clock = new Date(clock.getTime() + 5 * 60_000);
      expect(await retryDueSms(app.deps), c.answer).toBe(0);
      expect(requests, c.answer).toHaveLength(1);
    }
  });
});

describe('retries', () => {
  const tooMany = () => new Response(JSON.stringify({ RestException: { Status: 429, Message: 'Too many requests' } }), { status: 429 });
  const throttled = () => new Response(JSON.stringify({ RestException: { Status: 503, Message: 'Throttle limit exceeded' } }), { status: 503 });
  afterEach(() => {
    app.sleeps.length = 0;
    app.duringSleep.run = undefined;
  });

  it('never sends again after a 429, a 503 or a redirect: Exotel may have taken it, so it is unconfirmed, and the caller never waits', async () => {
    const cases = [
      { answer: tooMany, reason: 'http_429', from: '+919845100041' },
      { answer: throttled, reason: 'http_503', from: '+919845100042' },
      { answer: () => new Response(null, { status: 302, headers: { location: 'https://api.exotel.com/elsewhere' } }), reason: 'http_302', from: '+919845100048' },
    ];
    for (const { answer, reason, from } of cases) {
      clock = ist('2026-10-15 18:05');
      const clinic = await createClinic(app.t.db, { name: `Uncertain Answer Clinic ${from.slice(-2)}` });
      app.sms.failNext(answer());
      app.sleeps.length = 0;
      // The whole call, read-back included, finishes before anything is sent or waited for.
      const { heard } = await phoneCall(app, clinic, ['1', '1', ''], from);
      expect(heard[2]).toContain('We will send these details to your phone by SMS.');
      expect(app.sms.to(from)).toEqual([]);
      const logged = await quietly(() => app.settle());
      // The read-back's watch waits 20 s, finds the call over and sends once; nothing waits to send again,
      // and the call-end step's watch finds nothing left waiting after its first 3 s.
      expect(app.sleeps, reason).toEqual([20_000, 3_000]);
      expect((await smsRows(clinic))[0], reason).toMatchObject({ status: 'unconfirmed', attempts: 1, error: reason, failed_at: null, next_attempt_at: null, provider_ref: null });
      expect((await bookingSms(clinic))[0].sms_status, reason).toBeNull(); // never "not sent"
      expect(logged).toMatch(
        new RegExp(`SMS [0-9a-f-]{36} for appointment [0-9a-f-]{36}: Exotel's answer never came, couldn't be read or doesn't show whether it took the SMS \\(${reason}\\); it may have been sent, so it is not sent again`),
      );
      // Useful, but never the patient's number or Exotel's credentials.
      expect(logged).not.toContain(from.slice(3));
      expect(logged).not.toMatch(/exotel-key|exotel-token/);
      // No sweep ever sends it again.
      clock = new Date(clock.getTime() + 3 * 60_000);
      expect(await retryDueSms(app.deps), reason).toBe(0);
      expect(app.sms.to(from), reason).toHaveLength(1);
    }
  });

  it('tries a request that never reached Exotel again from the sweep, after 30 seconds and then two minutes, and stops at three attempts in all', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Exhausted Clinic' });
    const other = await createClinic(app.t.db, { name: 'Exhausted Other Clinic' });
    const from = '+919845100023';
    app.sms.failNext(connectionError('ECONNREFUSED'));
    const logged = await quietly(async () => {
      await book(clinic, from);
      const [waiting] = await smsRows(clinic);
      expect(waiting).toMatchObject({ status: 'retry', attempts: 1, error: 'no_connection', provider_ref: null });
      expect(waiting.next_attempt_at).toEqual(new Date(clock.getTime() + 30_000));
      expect((await bookingSms(clinic))[0].sms_status).toBeNull(); // pending: neither accepted nor failed yet

      // Not due yet: a sweep (the scheduled check's, or a delivery report's) leaves it alone, and another
      // booking's confirmation doesn't disturb it.
      clock = new Date(clock.getTime() + 20_000);
      await book(other, '+919845100022');
      expect(await retryDueSms(app.deps)).toBe(0);
      expect((await smsRows(clinic))[0]).toMatchObject({ status: 'retry', attempts: 1 });

      clock = new Date(clock.getTime() + 10_000);
      app.sms.failNext(connectionError('ENOTFOUND')); // the second attempt doesn't connect either
      expect(await retryDueSms(app.deps)).toBe(1);
      const [second] = await smsRows(clinic);
      expect(second).toMatchObject({ status: 'retry', attempts: 2, error: 'no_connection' });
      expect(second.next_attempt_at).toEqual(new Date(clock.getTime() + 120_000));

      clock = new Date(clock.getTime() + 120_000);
      app.sms.failNext(connectionError('EAI_AGAIN')); // nor the third
      expect(await retryDueSms(app.deps)).toBe(1);
      expect(await retryDueSms(app.deps)).toBe(0);
    });
    const [row] = await smsRows(clinic);
    expect(row).toMatchObject({ status: 'failed', attempts: 3, error: 'no_connection', next_attempt_at: null });
    expect(row.failed_at).toEqual(clock);
    // Not one request reached Exotel, so "not sent" is the truth.
    expect((await bookingSms(clinic))[0].sms_status).toBe('failed');
    expect(app.sms.requestsTo(from)).toHaveLength(3);
    expect(app.sms.to(from)).toHaveLength(0);
    // Only the two bookings' watches wait: no retry waits in a background task.
    expect(app.sleeps).toEqual([20_000, 3_000, 20_000, 3_000]);
    expect(logged).toMatch(/not accepted on attempt 3 \(no_connection\)/);
  });

  it('sends from the sweep once Exotel can be reached again, keeping the count of attempts', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Sweep Clinic' });
    const from = '+919845100021';
    app.sms.failNext(connectionError('ENOTFOUND')).failNext(connectionError('ECONNREFUSED'));
    await quietly(() => book(clinic, from));
    clock = new Date(clock.getTime() + 30_000);
    let attempted = -1;
    await quietly(async () => void (attempted = await retryDueSms(app.deps)));
    expect(attempted).toBe(1);
    clock = new Date(clock.getTime() + 120_000);
    expect(await retryDueSms(app.deps)).toBe(1);
    const [done] = await smsRows(clinic);
    expect(done).toMatchObject({ status: 'accepted', attempts: 3 });
    expect((await bookingSms(clinic))[0]).toMatchObject({ sms_status: 'accepted', sms_ref: done.provider_ref });
    expect(app.sms.to(from)).toHaveLength(1);
    expect(app.sms.requestsTo(from)).toHaveLength(3);
  });

  it('sends a second attempt only after a request that never reached Exotel, and never a third after an uncertain answer (a 429, a timeout or a 500)', async () => {
    const cases = [
      { label: '429 on the second attempt', second: () => tooMany(), reason: 'http_429' },
      { label: 'timeout on the second attempt', second: () => timeoutError(), reason: 'timeout' },
      { label: '500 on the second attempt', second: () => new Response('{}', { status: 500 }), reason: 'http_500' },
    ];
    for (const [i, c] of cases.entries()) {
      clock = ist('2026-10-15 18:05');
      const from = `+9198451000${81 + i}`;
      const clinic = await createClinic(app.t.db, { name: `Second Attempt Clinic ${i}` });
      app.sms.failNext(connectionError('ECONNREFUSED')).failNext(c.second());
      await quietly(() => book(clinic, from));
      expect((await smsRows(clinic))[0], c.label).toMatchObject({ status: 'retry', attempts: 1, error: 'no_connection' });
      clock = new Date(clock.getTime() + 30_000);
      let attempted = -1;
      const logged = await quietly(async () => void (attempted = await retryDueSms(app.deps)));
      expect(attempted, c.label).toBe(1);
      expect(logged, c.label).toContain(`(${c.reason}); it may have been sent, so it is not sent again`);
      expect((await smsRows(clinic))[0], c.label).toMatchObject({ status: 'unconfirmed', attempts: 2, error: c.reason, failed_at: null, next_attempt_at: null });
      expect((await bookingSms(clinic))[0].sms_status, c.label).toBeNull();
      // Never a third attempt, however long the sweeps go on.
      for (const minutes of [3, 10, 30]) {
        clock = new Date(ist('2026-10-15 18:05').getTime() + minutes * 60_000);
        expect(await retryDueSms(app.deps), `${c.label}, ${minutes} min`).toBe(0);
      }
      expect(app.sms.requestsTo(from), c.label).toHaveLength(2);
      expect(app.sms.to(from), c.label).toHaveLength(1); // the first request never reached Exotel
    }
  });

  it('never retries a timeout, a server error or an uncertain connection, after which Exotel may have queued the SMS, and never calls it failed', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'No Retry Clinic' });
    app.sms.failNext(new Response('{}', { status: 500 }));
    const logged = await quietly(() => book(clinic, '+919845100024'));
    // Unconfirmed: not failed (no failed_at), not due again, and the booking's outcome stays unknown.
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'unconfirmed', attempts: 1, error: 'http_500', failed_at: null, next_attempt_at: null, provider_ref: null, sent_at: null });
    expect((await bookingSms(clinic))[0].sms_status).toBeNull();
    expect(logged).toMatch(
      /SMS [0-9a-f-]{36} for appointment [0-9a-f-]{36}: Exotel's answer never came, couldn't be read or doesn't show whether it took the SMS \(http_500\); it may have been sent, so it is not sent again/,
    );
    expect(logged).not.toContain('5100024');
    expect(app.sleeps).toEqual([20_000, 3_000]); // the watches only: no retry wait
    clock = new Date(clock.getTime() + 60_000);
    expect(await retryDueSms(app.deps)).toBe(0);
    expect(app.sms.to('+919845100024')).toHaveLength(1);

    // The same through the whole confirmation: each is unconfirmed at once, with no wait and no second request.
    const cases = [
      { error: timeoutError(), reason: 'timeout', from: '+919845100043' },
      { error: connectionError('ECONNRESET'), reason: 'network_error', from: '+919845100044' },
    ];
    for (const { error, reason, from } of cases) {
      const requests: string[] = [];
      const network: typeof fetch = async (input, init) => {
        if (String(input).includes('/Calls/')) return app.sms.fetch(input, init); // Call Details: the call is over
        requests.push(String(input));
        throw error;
      };
      const deps = { ...app.deps, notify: createNotifier(app.config.notify, network) };
      const target = await createClinic(app.t.db, { name: `Uncertain Clinic ${reason}` });
      await phoneCall({ ...app, handler: createApp(deps) }, target, ['1', '1', ''], from);
      await quietly(() => app.settle());
      expect((await smsRows(target))[0], reason).toMatchObject({ status: 'unconfirmed', attempts: 1, error: reason, failed_at: null });
      expect((await bookingSms(target))[0].sms_status, reason).toBeNull();
      expect(requests, reason).toHaveLength(1);
    }
    expect(app.sleeps).toEqual([20_000, 3_000, 20_000, 3_000, 20_000, 3_000]); // the watches only: no retry wait

    // The adapter's classification: only "no address" or "refused" means the request never left.
    const failing = (error: Error) => createBookingSmsSender(TEST_NOTIFY_CONFIG.bookingSms!, async () => Promise.reject(error));
    expect(await failing(timeoutError()).send('+919845100024', 'x')).toEqual({ ok: false, reason: 'timeout', uncertain: true });
    expect(await failing(connectionError('ECONNRESET')).send('+919845100024', 'x')).toEqual({ ok: false, reason: 'network_error', uncertain: true });
    expect(await failing(connectionError('ENOTFOUND')).send('+919845100024', 'x')).toEqual({ ok: false, reason: 'no_connection', retryable: true });
  });

  it('leaves a no-connection failure to the sweep (no wait in the background task)', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'No Connection Clinic' });
    let sends = 0;
    const network: typeof fetch = async (input, init) => {
      if (!String(input).includes('/Calls/') && ++sends === 1) throw connectionError('ENOTFOUND');
      return app.sms.fetch(input, init);
    };
    const deps = { ...app.deps, notify: createNotifier(app.config.notify, network) };
    await phoneCall({ ...app, handler: createApp(deps) }, clinic, ['1', '1', ''], '+919845100045');
    await quietly(() => app.settle());
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'retry', attempts: 1, error: 'no_connection' });
    expect(app.sleeps).toEqual([20_000, 3_000]); // the watches only: no retry wait
    clock = new Date(clock.getTime() + 30_000);
    expect(await retryDueSms(deps)).toBe(1);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'accepted', attempts: 2 });
  });

  it('never sends a retry twice when two sweeps run at once', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Two Sweeps Clinic' });
    const from = '+919845100047';
    app.sms.failNext(connectionError('ECONNREFUSED'));
    await quietly(() => book(clinic, from));
    clock = new Date(clock.getTime() + 30_000);
    const [a, b] = await Promise.all([retryDueSms(app.deps), retryDueSms(app.deps)]);
    expect(a + b).toBe(1);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'accepted', attempts: 2 });
    expect(app.sms.to(from)).toHaveLength(1);
    expect(app.sms.requestsTo(from)).toHaveLength(2);
  });

  it('tries the other due messages when one fails mid-sweep, and logs only its id', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await createClinic(app.t.db, { name: 'Poisoned Retry Clinic' });
    const b = await createClinic(app.t.db, { name: 'Healthy Retry Clinic' });
    app.sms.failNext(connectionError('ECONNREFUSED')).failNext(connectionError('ECONNREFUSED'));
    await quietly(async () => {
      await book(a, '+919845100058');
      await book(b, '+919845100059');
    });
    const [rowA] = await smsRows(a);
    expect(rowA).toMatchObject({ status: 'retry', attempts: 1 });
    expect((await smsRows(b))[0]).toMatchObject({ status: 'retry', attempts: 1 });
    clock = new Date(clock.getTime() + 31_000);
    const deps = { ...app.deps, db: failingOnce((text, values) => /SET status = 'sending', attempts = attempts \+ CASE/.test(text) && values?.[0] === rowA.id) };
    let attempted = -1;
    const logged = await quietly(async () => void (attempted = await retryDueSms(deps)));
    expect(attempted).toBe(1);
    expect(logged).toContain(`SMS ${rowA.id} could not be tried again (Error: connection lost); the others carry on`);
    expect(logged).not.toContain('5100058');
    expect((await smsRows(b))[0]).toMatchObject({ status: 'accepted', attempts: 2 });
    // The failed claim changed nothing: the next sweep sends it, once.
    expect((await smsRows(a))[0]).toMatchObject({ status: 'retry', attempts: 1 });
    expect(await retryDueSms(app.deps)).toBe(1);
    expect((await smsRows(a))[0]).toMatchObject({ status: 'accepted', attempts: 2 });
    expect(app.sms.requestsTo('+919845100058')).toHaveLength(2);
    expect(app.sms.requestsTo('+919845100059')).toHaveLength(2);
  });

  it("settles an unconfirmed SMS by Exotel's later delivery report on its own URL, which binds its SmsSid", async () => {
    clock = ist('2026-10-15 18:05');
    const delivered = await createClinic(app.t.db, { name: 'Late Delivered Clinic' });
    const failed = await createClinic(app.t.db, { name: 'Late Failed Clinic' });
    app.sms.failNext(new Response('{}', { status: 504 })).failNext(new Response('{}', { status: 500 }));
    await quietly(async () => {
      await book(delivered, '+919845100060');
      await book(failed, '+919845100061');
    });
    const [row] = await smsRows(delivered);
    expect(row).toMatchObject({ status: 'unconfirmed', error: 'http_504', provider_ref: null });
    // Exotel had queued it after all: its report names the SmsSid, which the message now keeps.
    expect((await report(callbackPath(row.id), { SmsSid: 'sms_exotel_took_it', Status: 'sent', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20005' })).status).toBe(200);
    expect((await smsRows(delivered))[0]).toMatchObject({ status: 'delivered', provider_ref: 'sms_exotel_took_it', error: null, failed_at: null });
    expect((await bookingSms(delivered))[0]).toMatchObject({ sms_status: 'accepted', sms_ref: 'sms_exotel_took_it' });
    // Bound now: a report naming another SmsSid is refused, and changes nothing.
    expect((await report(callbackPath(row.id), { SmsSid: 'sms_someone_else', DetailedStatusCode: '23082' })).status).toBe(404);
    expect((await smsRows(delivered))[0]).toMatchObject({ status: 'delivered' });

    // A report that it failed settles it as failed, on the booking too.
    const [other] = await smsRows(failed);
    expect(other).toMatchObject({ status: 'unconfirmed', error: 'http_500' });
    expect((await bookingSms(failed))[0].sms_status).toBeNull();
    expect((await report(callbackPath(other.id), { SmsSid: 'sms_dropped_at_dlt', Status: 'failed', DetailedStatus: 'FAILED_DLT_TEMPLATE_MISMATCH', DetailedStatusCode: '23082' })).status).toBe(200);
    expect((await smsRows(failed))[0]).toMatchObject({ status: 'failed', provider_ref: 'sms_dropped_at_dlt' });
    expect((await bookingSms(failed))[0].sms_status).toBe('failed');
    // Neither is ever sent again.
    clock = new Date(clock.getTime() + 5 * 60_000);
    await quietly(async () => void (await retryDueSms(app.deps)));
    expect((await smsRows(delivered))[0]).toMatchObject({ status: 'delivered', attempts: 1 });
    expect((await smsRows(failed))[0]).toMatchObject({ status: 'failed', attempts: 1 });
    expect(app.sms.to('+919845100060')).toHaveLength(1);
    expect(app.sms.to('+919845100061')).toHaveLength(1);
  });

  it('moves an unconfirmed SMS on by a late "queued" report, and then by its delivery, and never sends it again', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Late Queued Clinic' });
    const from = '+919845100062';
    app.sms.failNext(timeoutError());
    await quietly(() => book(clinic, from));
    const [row] = await smsRows(clinic);
    expect(row).toMatchObject({ status: 'unconfirmed', error: 'timeout', provider_ref: null });
    expect((await bookingSms(clinic))[0].sms_status).toBeNull();
    // Exotel's report that it queued the SMS: accepted, bound to its SmsSid, and no longer unconfirmed.
    clock = new Date(clock.getTime() + 60_000);
    expect((await report(callbackPath(row.id), { SmsSid: 'sms_late_queued', Status: 'queued' })).status).toBe(200);
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'accepted', provider_ref: 'sms_late_queued', error: null });
    expect((await bookingSms(clinic))[0]).toMatchObject({ sms_status: 'accepted', sms_ref: 'sms_late_queued' });
    // Then its delivery.
    clock = new Date(clock.getTime() + 60_000);
    expect((await report(callbackPath(row.id), { SmsSid: 'sms_late_queued', Status: 'sent', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20005' })).status).toBe(200);
    const [after] = await smsRows(clinic);
    expect(after).toMatchObject({ status: 'delivered', provider_ref: 'sms_late_queued', provider_code: 20005, attempts: 1, error: null });
    expect(after.delivered_at).toEqual(clock);
    expect((await bookingSms(clinic))[0]).toMatchObject({ sms_status: 'accepted', sms_ref: 'sms_late_queued' });
    // A report for another SmsSid is refused now that it is bound, and nothing is ever sent again.
    const refused = await quietly(async () => void expect((await report(callbackPath(row.id), { SmsSid: 'sms_someone_else', Status: 'failed' })).status).toBe(404));
    expect(refused).toContain('delivery report for a different SmsSid; refused');
    clock = new Date(clock.getTime() + 10 * 60_000);
    expect(await retryDueSms(app.deps)).toBe(0);
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('never lets a late "accepted" replace a booking whose confirmation already failed', async () => {
    const clinic = await createClinic(app.t.db, { name: 'Late Accepted Clinic' });
    await book(clinic, '+919845100055');
    const [booking] = await bookingSms(clinic);
    // As if a "failed" delivery report landed between a task recording Exotel's answer and updating the booking.
    await app.t.db.query(`UPDATE appointments SET sms_status = 'failed' WHERE id = $1`, [booking.id]);
    await recordOnBooking(app.deps, clinic.businessId, booking.id, 'accepted', 'sms_late');
    expect((await bookingSms(clinic))[0].sms_status).toBe('failed');
    // Failed still replaces accepted, and accepted fills in an empty status.
    await app.t.db.query(`UPDATE appointments SET sms_status = NULL WHERE id = $1`, [booking.id]);
    await recordOnBooking(app.deps, clinic.businessId, booking.id, 'accepted', 'sms_late');
    expect((await bookingSms(clinic))[0].sms_status).toBe('accepted');
    await recordOnBooking(app.deps, clinic.businessId, booking.id, 'failed', null);
    expect((await bookingSms(clinic))[0].sms_status).toBe('failed');
  });

  it('keeps the attempt count and the 25-minute window when the sweep comes late', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Window Clinic' });
    app.sms.failNext(connectionError('ECONNREFUSED'));
    await quietly(() => book(clinic, '+919845100056'));
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'retry', attempts: 1 });
    // No sweep came along for 26 minutes: the message is given up, never sent a second time, and the sweep's
    // claim that found it too late isn't counted as an attempt (one request, one attempt).
    clock = new Date(clock.getTime() + 26 * 60_000);
    expect(await quietly(async () => void expect(await retryDueSms(app.deps)).toBe(0))).toContain('not sent again (retry_window_passed)');
    expect((await smsRows(clinic))[0]).toMatchObject({ status: 'failed', attempts: 1, error: 'retry_window_passed' });
    expect((await bookingSms(clinic))[0].sms_status).toBe('failed');
    expect(app.sms.requestsTo('+919845100056')).toHaveLength(1);
    // And the database refuses any attempt count beyond its limit.
    await expect(app.t.db.query(`UPDATE sms_messages SET attempts = 11 WHERE business_id = $1`, [clinic.businessId])).rejects.toThrow();
  });

  it('sends a retry claimed exactly at its send_by and counts it, but gives up one claimed a millisecond later without counting it', async () => {
    const sendBy = ist('2026-10-15 18:30'); // 25 minutes after the booking
    const retrying = async (name: string, from: string) => {
      clock = ist('2026-10-15 18:05');
      const clinic = await createClinic(app.t.db, { name });
      app.sms.failNext(connectionError('ECONNREFUSED'));
      await quietly(() => book(clinic, from));
      expect((await smsRows(clinic))[0]).toMatchObject({ status: 'retry', attempts: 1, send_by: sendBy });
      return clinic;
    };
    // At its send_by the message is still in time (as for the first attempt): claimed, counted and sent.
    const onTime = await retrying('Deadline On Time Clinic', '+919845100057');
    clock = sendBy;
    await quietly(async () => void expect(await retryDueSms(app.deps)).toBe(1));
    expect((await smsRows(onTime))[0]).toMatchObject({ status: 'accepted', attempts: 2 });
    expect(app.sms.requestsTo('+919845100057')).toHaveLength(2);
    // A millisecond later it is given up unsent, and the claim that found it too late isn't an attempt:
    // the count still matches the requests made.
    const late = await retrying('Deadline Late Clinic', '+919845100063');
    clock = new Date(sendBy.getTime() + 1);
    expect(await quietly(async () => void expect(await retryDueSms(app.deps)).toBe(0))).toContain('not sent again (retry_window_passed)');
    expect((await smsRows(late))[0]).toMatchObject({ status: 'failed', attempts: 1, error: 'retry_window_passed' });
    expect((await bookingSms(late))[0].sms_status).toBe('failed');
    expect(app.sms.requestsTo('+919845100063')).toHaveLength(1);
  });

  it("doesn't send a sweep retry for a booking that was cancelled or is past the retry window", async () => {
    clock = ist('2026-10-15 18:05');
    const cancelled = await createClinic(app.t.db, { name: 'Cancelled Retry Clinic' });
    const late = await createClinic(app.t.db, { name: 'Late Retry Clinic' });
    app.sms.failNext(connectionError('ECONNREFUSED')).failNext(connectionError('ECONNREFUSED'));
    await quietly(async () => {
      await book(cancelled, '+919845100025');
      await book(late, '+919845100026');
    });
    await app.t.db.query(`UPDATE appointments SET status = 'cancelled', cancelled_at = $2 WHERE business_id = $1`, [cancelled.businessId, clock]);
    // The late one's send_by passes before its retry is due (as if no booking or report came along to
    // sweep it in time).
    await app.t.db.query(`UPDATE sms_messages SET send_by = $2 WHERE business_id = $1`, [late.businessId, new Date(clock.getTime() + 20_000)]);
    clock = new Date(clock.getTime() + 31_000);
    await quietly(async () => void expect(await retryDueSms(app.deps)).toBe(0));
    expect((await smsRows(cancelled))[0]).toMatchObject({ status: 'failed', error: 'booking_changed' });
    expect((await smsRows(late))[0]).toMatchObject({ status: 'failed', error: 'retry_window_passed', attempts: 1 });
    expect((await bookingSms(late))[0].sms_status).toBe('failed');
    expect(app.sms.requestsTo('+919845100025')).toHaveLength(1);
    expect(app.sms.requestsTo('+919845100026')).toHaveLength(1);
  });

  it('runs due retries after a delivery report too', async () => {
    clock = ist('2026-10-15 18:05');
    const waiting = await createClinic(app.t.db, { name: 'Report Sweep Clinic A' });
    const reported = await createClinic(app.t.db, { name: 'Report Sweep Clinic B' });
    app.sms.failNext(connectionError('ECONNREFUSED'));
    await quietly(() => book(waiting, '+919845100027'));
    await book(reported, '+919845100028');
    clock = new Date(clock.getTime() + 31_000);
    const [row] = await smsRows(reported);
    await report(callbackPath(row.id), { SmsSid: row.provider_ref!, Status: 'sent', DetailedStatusCode: '20005' });
    expect(app.pendingWork()).toBe(1);
    await app.settle();
    expect((await smsRows(waiting))[0]).toMatchObject({ status: 'accepted', attempts: 2 });
  });
});

describe('the mock SMS provider', () => {
  const settings = (env: Record<string, string>) => loadBookingSmsSettings((name) => env[name]);

  it('needs no Exotel account or DLT ids, and is refused on a deployed (https) site', () => {
    const local = settings({ BOOKING_SMS_PROVIDER: 'mock', BOOKING_SMS_ENABLED: 'true', APP_URL: 'http://localhost:4321' });
    expect(local).toMatchObject({ enabled: true, provider: 'mock', missing: [], problems: [] });
    expect(local.config).toMatchObject({ provider: 'mock', statusCallbackBase: null, template: taggedBookingTemplate(local.message), smsType: 'transactional' });

    const deployed = settings({ BOOKING_SMS_PROVIDER: 'mock', BOOKING_SMS_ENABLED: 'true', APP_URL: 'https://kartha.example' });
    expect(deployed.config).toBeNull();
    const refused = ['BOOKING_SMS_PROVIDER=mock is for local development only (npm run dev), and is refused on Netlify or when APP_URL is an https:// site.'];
    expect(deployed.problems).toEqual(refused);
    // A Deploy Preview may have no APP_URL: inside Netlify's runtime the mock is refused anyway.
    const preview = loadBookingSmsSettings((name) => ({ BOOKING_SMS_PROVIDER: 'mock', BOOKING_SMS_ENABLED: 'true' })[name], { onNetlify: true });
    expect(preview).toMatchObject({ config: null, problems: refused });
    expect(settings({ BOOKING_SMS_PROVIDER: 'twilio' }).problems).toEqual(['BOOKING_SMS_PROVIDER must be one of: exotel, mock.']);
    // The switch still decides: the mock is off unless BOOKING_SMS_ENABLED=true.
    const problems: string[] = [];
    expect(loadNotifyConfig((name) => ({ BOOKING_SMS_PROVIDER: 'mock' })[name], problems).bookingSms).toBeNull();
  });

  it('books, records and "sends" with no request leaving the app, promises the caller nothing, and says so on /api/health', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Mock Clinic' });
    const problems: string[] = [];
    const notify = loadNotifyConfig((name) => ({ BOOKING_SMS_PROVIDER: 'mock', BOOKING_SMS_ENABLED: 'true' })[name], problems);
    expect(problems).toEqual([]);
    const network: typeof fetch = async (input) => {
      throw new Error(`No request may leave with the mock provider: ${String(input)}`);
    };
    const handler = createApp({ ...app.deps, config: { ...app.config, notify }, notify: createNotifier(notify, network) });
    const info = console.info;
    const logged: string[] = [];
    console.info = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    try {
      const { heard } = await phoneCall({ ...app, handler }, clinic, ['1', '1', ''], '+919845100031');
      // Nothing will reach the caller's phone, so the read-back doesn't promise an SMS.
      expect(heard[2]).not.toContain('SMS');
      await app.settle();
    } finally {
      console.info = info;
    }
    const [row] = await smsRows(clinic);
    expect(row).toMatchObject({ provider: 'mock', status: 'accepted', to_phone: '+919845100031' });
    expect(row.provider_ref).toMatch(/^mock_/);
    expect(app.sms.to('+919845100031')).toEqual([]);
    expect(logged.join('\n')).toMatch(/\[sms:mock\] not sent \(mock provider\) to \+91 ••••••0031/);
    expect(logged.join('\n')).toContain('Token 18 with');
    expect(logged.join('\n')).not.toContain('9845100031');

    const health = await (await handler(new Request(`${ORIGIN}/api/health`))).json();
    expect(health.notify.bookingSms).toEqual({ enabled: true, provider: 'mock', callStatus: 'mock', configured: true });
    // The clinic dashboard doesn't say confirmation SMS is on either.
    const { bookingSmsReachesPatients } = await import('../src/server/booking/confirm.ts');
    expect(bookingSmsReachesPatients({ notify: createNotifier(notify, network) })).toBe(false);
    expect(bookingSmsReachesPatients(app.deps)).toBe(true);
  });

  it('logs the number masked', async () => {
    const lines: string[] = [];
    const sender = createMockBookingSmsSender((line) => lines.push(line));
    const result = await sender.send('+919845012345', 'Token 1 is booked. -Kartha');
    expect(result).toMatchObject({ ok: true, id: expect.stringMatching(/^mock_/) });
    expect(lines.join('\n')).not.toContain('9845012345');
  });
});

describe('SMS templates', () => {
  it('keeps every text in one place, with the confirmation sent and the drafts not', () => {
    expect(Object.keys(SMS_TEMPLATES)).toEqual(['booking_confirmation', 'booking_reminder', 'booking_cancellation']);
    expect(SMS_TEMPLATES.booking_confirmation.every((t) => t.sent)).toBe(true);
    expect([...SMS_TEMPLATES.booking_reminder, ...SMS_TEMPLATES.booking_cancellation].every((t) => !t.sent)).toBe(true);
  });

  it('drafts the reminder and the cancellation within TRAI defaults: three variables, mostly fixed text, plain, one SMS', () => {
    const longest = { token: '500', doctor: 'Dr. Venkatasubramanian Ramachandran', clinic: 'Sri Lakshmi Venkateshwara Multispeciality Clinic', date: 'Wed 30 Sep', time: '11:45 AM-12:00 PM' };
    for (const draft of [...SMS_TEMPLATES.booking_reminder, ...SMS_TEMPLATES.booking_cancellation]) {
      const aligned = alignBookingSms(draft.message, draft.dltText);
      expect(aligned.ok, draft.kind).toBe(true);
      if (!aligned.ok) continue;
      expect(aligned.variables, draft.kind).toHaveLength(3);
      expect(draft.dltText).toMatch(/-Kartha$/);
      const fixed = aligned.fixed.join('').length;
      const text = bookingSmsText({ message: draft.message, template: draft.dltText }, longest)!;
      expect(fixed / text.length, draft.kind).toBeGreaterThanOrEqual(0.3);
      expect(text, draft.kind).toMatch(/^[ -~]*$/);
      expect(smsParts(text), draft.kind).toBeLessThanOrEqual(2);
    }
    expect(SMS_TEMPLATES.booking_cancellation[0].dltText).toBe(
      'Your appointment ({#alphanumeric#}) for ({#alphanumeric#}) is cancelled. Token {#numeric#} is no longer valid. Please call the clinic to book again. -Kartha',
    );
  });
});
