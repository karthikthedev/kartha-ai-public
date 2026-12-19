import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BookingSms } from '../src/components/app/api.ts';
import { SMS_UNCONFIRMED_TEXT, smsAdminDetail, smsReasonText, smsSummary } from '../src/components/app/clinic/sms.ts';
import { smsFailure } from '../src/server/booking/calendar.ts';
import { retryDueSms } from '../src/server/booking/confirm.ts';
import { claimRetry, expireWaitingSms, SMS_RETRY_WINDOW_MS, SMS_SENDING_STALE_MS, smsCallbackSignature, smsUpkeep } from '../src/server/booking/sms-log.ts';
import { createBookingSmsSender, EXOTEL_SMS_TIMEOUT_MS } from '../src/server/notify/sms.ts';
import { SMS_FAILURES, type SmsStatus } from '../src/shared/domain.ts';
import { createTestApp, ORIGIN, type Browser, type TestApp } from './helpers/app.ts';
import { createClinic, ist, phoneCall, signInAsAdmin, signInAsOwnerOf } from './helpers/booking.ts';
import { connectionError, TEST_NOTIFY_CONFIG, timeoutError } from './helpers/fake-notify.ts';

/**
 * The confirmation SMS in the clinic's and Kartha's booking dialog (GET …/appointments/:id, `sms`): where
 * the SMS is, never more than Kartha knows, Exotel's details and Kartha's reason codes for Kartha's admins
 * only, other clinics kept out, and a database without the sms_messages table. Fictional clinics, doctors
 * and numbers only.
 */
let app: TestApp;
let clock = ist('2026-10-15 18:05'); // a Thursday evening: the phone menu offers token 18 (18:15)
beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
});
afterEach(async () => {
  await app.settle();
});
afterAll(async () => {
  await app?.stop();
});

let counter = 0;

/** Runs with console.warn and console.error captured (a failed send logs its ids and reason code). */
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

/**
 * A clinic, its signed-in owner, a signed-in Kartha admin, and one booking made on the phone menu at 18:05,
 * so its SMS's send_by is 18:30. `failFirstSend`: Exotel's answer (or the error instead of one) to the
 * booking's first SMS request.
 */
async function phoneBooking(options: { keepLive?: boolean; failFirstSend?: Response | Error } = {}) {
  clock = ist('2026-10-15 18:05');
  const n = ++counter;
  const clinic = await createClinic(app.t.db);
  const owner = await signInAsOwnerOf(app, clinic.businessId, `sms-owner-${n}@clinic.example`);
  const admin = await signInAsAdmin(app, `sms-viewer-${n}@kartha.example`);
  const phone = `+91984504${String(n).padStart(4, '0')}`;
  const call = async () => {
    await phoneCall(app, clinic, ['1', '1', ''], phone, { keepLive: options.keepLive });
    await app.settle();
  };
  if (options.failFirstSend) {
    app.sms.failNext(options.failFirstSend);
    await quietly(call);
  } else {
    await call();
  }
  const { rows } = await app.t.db.query<{ id: string }>(`SELECT id FROM appointments WHERE business_id = $1 AND channel = 'phone'`, [clinic.businessId]);
  expect(rows).toHaveLength(1);
  const id = rows[0].id;
  const sms = async () =>
    (
      await app.t.db.query<{ id: string; business_id: string; provider_ref: string | null }>(
        `SELECT id, business_id, provider_ref FROM sms_messages WHERE appointment_id = $1`,
        [id],
      )
    ).rows[0];
  const adminPath = `/api/admin/clinics/${clinic.businessId}/appointments/${id}`;
  /** The SMS as Kartha's admin dialog gets it. */
  const adminView = async () => {
    const res = await admin.get(adminPath);
    expect(res.status).toBe(200);
    return res.body.sms as BookingSms;
  };
  return { clinic, owner, admin, phone, id, sms, adminPath, adminView };
}

function report(smsId: string, fields: Record<string, string>) {
  return app.handler(
    new Request(`${ORIGIN}/api/sms/status/${smsId}/${smsCallbackSignature(app.config.hashSecret, smsId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    }),
  );
}

/** Times as the API gives them, so a test can name them. */
const asIs = (at: string) => at;
const iso = (at: Date) => at.toISOString();
const later = (ms: number) => (clock = new Date(clock.getTime() + ms));

/** The fields a clinic gets for its booking's SMS: Kartha's own account of it, nothing of Exotel's. */
const CLINIC_SMS_FIELDS = ['callEndedAt', 'deliveredAt', 'failedAt', 'failure', 'provider', 'recordedAt', 'sentAt', 'status', 'stuck'];

/**
 * What the clinic's booking dialog gets for the SMS and the words it shows, checked on the way: only the
 * clinic's fields, and nowhere the message's SmsSid, Exotel's status or code, or Kartha's reason code
 * (Kartha's own names for an SMS that was never sent, such as call_end_unverified, are its `failure` too).
 */
async function clinicView(owner: Browser, id: string) {
  const res = await owner.get(`/api/appointments/${id}`);
  expect(res.status).toBe(200);
  const sms = res.body.sms as BookingSms;
  expect(Object.keys(sms).sort()).toEqual(CLINIC_SMS_FIELDS);
  const raw = (await app.t.db.query<{ m: Record<string, unknown> }>(`SELECT to_jsonb(m) AS m FROM sms_messages m WHERE m.appointment_id = $1`, [id])).rows[0].m;
  const words = smsSummary(sms, res.body.appointment.smsStatus, asIs);
  if (words === null) throw new Error('The dialog shows nothing about this SMS');
  for (const column of ['provider_ref', 'error', 'provider_status']) {
    const value = raw[column];
    if (typeof value !== 'string' || (SMS_FAILURES as readonly string[]).includes(value)) continue;
    expect(`${JSON.stringify(res.body)} ${words}`, column).not.toContain(value);
  }
  if (raw.provider_code !== null) expect(`${JSON.stringify(sms)} ${words}`).not.toContain(String(raw.provider_code));
  expect(smsAdminDetail(sms, asIs)).toBeNull();
  return { sms, words, raw, smsStatus: res.body.appointment.smsStatus as string | null };
}

const badRequest = () => new Response(JSON.stringify({ RestException: { Status: 400, Message: 'Bad request' } }), { status: 400 });
const throttled = () => new Response(JSON.stringify({ RestException: { Status: 503, Message: 'Throttle limit exceeded' } }), { status: 503 });
const NOT_YET = "Not sent yet: Kartha couldn't reach Exotel or didn't start the request, so it will try again.";
const NEVER_REACHED = /^Not sent( \(.+\))?: it never reached Exotel, and Kartha has stopped trying\.$/;
const CALL_END_UNVERIFIED = "Not sent: Exotel didn't confirm, within 25 minutes of the booking, that the call had ended.";

describe('the confirmation SMS in the booking dialog', () => {
  it("shows the clinic where the SMS is, and only Kartha's admins Exotel's SmsSid and codes", async () => {
    const { owner, admin, id, sms, adminPath } = await phoneBooking();
    const row = await sms();
    expect(row.provider_ref).toBeTruthy();

    const mine = await owner.get(`/api/appointments/${id}`);
    expect(mine.status).toBe(200);
    expect(mine.body.sms).toEqual({
      status: 'accepted',
      provider: 'exotel',
      recordedAt: expect.any(String),
      callEndedAt: expect.any(String),
      sentAt: expect.any(String),
      deliveredAt: null,
      failedAt: null,
      failure: null,
      stuck: null,
    });
    expect(JSON.stringify(mine.body)).not.toContain(row.provider_ref);

    const theirs = await admin.get(adminPath);
    expect(theirs.status).toBe(200);
    expect(theirs.body.sms).toMatchObject({
      status: 'accepted',
      admin: { smsSid: row.provider_ref, error: null, attempts: 1, callEndVia: expect.stringMatching(/^(read_back|call_end)$/), callCheckError: null },
    });

    // Exotel's delivery report, through the signed callback: delivered, with Exotel's detail for the admin only.
    clock = ist('2026-10-15 18:07');
    expect((await report(row.id, { SmsSid: row.provider_ref!, Status: 'sent', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20005' })).status).toBe(200);
    const delivered = (await owner.get(`/api/appointments/${id}`)).body;
    expect(delivered.sms).toMatchObject({ status: 'delivered', deliveredAt: expect.any(String), failure: null });
    expect(delivered.sms).not.toHaveProperty('admin');
    expect(JSON.stringify(delivered)).not.toContain('DELIVERED_TO_HANDSET');
    expect((await admin.get(adminPath)).body.sms.admin).toMatchObject({ providerStatus: 'DELIVERED_TO_HANDSET', providerCode: 20005 });
  });

  it('says the SMS waits while the call is still live, and nothing has been sent', async () => {
    const { owner, phone, id } = await phoneBooking({ keepLive: true });
    expect(app.sms.to(phone)).toEqual([]);
    const detail = (await owner.get(`/api/appointments/${id}`)).body;
    expect(detail.sms).toMatchObject({ status: 'waiting', callEndedAt: null, sentAt: null, failure: null, stuck: null });
  });

  it('explains a confirmation whose call Exotel never reported over in time', async () => {
    const { owner, admin, phone, id, sms, adminPath } = await phoneBooking({ keepLive: true });
    expect(await expireWaitingSms(app.deps, await sms())).toBe(true);
    expect((await owner.get(`/api/appointments/${id}`)).body.sms).toMatchObject({ status: 'failed', failure: 'call_end_unverified', sentAt: null });
    expect((await admin.get(adminPath)).body.sms.admin).toMatchObject({ smsSid: null, error: 'call_end_unverified', attempts: 0 });
    expect(app.sms.to(phone)).toEqual([]);
  });

  it('never calls an SMS that Exotel took "not sent": a failed delivery report is "not delivered"', async () => {
    const { owner, id, sms } = await phoneBooking();
    const row = await sms();
    expect((await report(row.id, { SmsSid: row.provider_ref!, Status: 'failed', DetailedStatus: 'FAILED_EXPIRED', DetailedStatusCode: '23050' })).status).toBe(200);
    const view = await clinicView(owner, id);
    expect(view.sms).toMatchObject({ status: 'failed', failure: 'not_delivered', failedAt: expect.any(String) });
    expect(view.words).toMatch(/^Not delivered \(.+\): Exotel took it, then reported that it didn't reach the phone\.$/);
  });

  it("keeps another clinic's booking, and its SMS, out of reach", async () => {
    const { clinic, id } = await phoneBooking();
    const other = await createClinic(app.t.db);
    const otherOwner = await signInAsOwnerOf(app, other.businessId, `sms-other-${++counter}@clinic.example`);
    const otherAdmin = await signInAsAdmin(app, `sms-other-admin-${counter}@kartha.example`);
    const asOtherClinic = await otherOwner.get(`/api/appointments/${id}`);
    expect(asOtherClinic.status).toBe(404);
    expect(asOtherClinic.body).not.toHaveProperty('sms');
    // An admin asking under the wrong clinic gets nothing either: the booking is looked up with that clinic.
    expect((await otherAdmin.get(`/api/admin/clinics/${other.businessId}/appointments/${id}`)).status).toBe(404);
    expect((await otherAdmin.get(`/api/admin/clinics/${clinic.businessId}/appointments/${id}`)).status).toBe(200);
  });

  it('shows a booking without an SMS, such as one made in the dashboard, with no SMS', async () => {
    const { clinic, owner } = await phoneBooking();
    const doctorId = Object.values(clinic.doctors)[0];
    const made = await owner.post('/api/appointments', { doctorId, date: '2026-10-16', token: 3, status: 'booked', phone: '98450 49999' });
    expect(made.status).toBe(201);
    const detail = (await owner.get(`/api/appointments/${made.body.appointment.id}`)).body;
    expect(detail.sms).toBeNull();
    expect(detail.appointment.smsStatus).toBeNull();
  });
});

describe('an SMS whose outcome Exotel never confirmed (unconfirmed)', () => {
  it('shows it as maybe sent, never as not sent, while no delivery report comes', async () => {
    const { owner, phone, id, adminView } = await phoneBooking({ failFirstSend: throttled() });
    const first = await clinicView(owner, id);
    expect(first.raw).toMatchObject({ status: 'unconfirmed', error: 'http_503', provider_ref: null, attempts: 1 });
    expect(first.sms).toMatchObject({ status: 'unconfirmed', failure: null, stuck: null, sentAt: null, failedAt: null });
    expect(first.words).toBe("Exotel didn't confirm this SMS: it may have been sent, and Kartha won't send it again.");
    expect(first.smsStatus).toBeNull();

    // Kartha's admins see what happened, and the code.
    const theirs = await adminView();
    expect(theirs.admin).toMatchObject({ smsSid: null, error: 'http_503', attempts: 1, nextAttemptAt: null, sendBy: iso(ist('2026-10-15 18:30')) });
    expect(smsAdminDetail(theirs, asIs)).toMatch(/^unconfirmed, so Exotel may have it: Exotel answered 503 \(throttled, or the service down\) · reason code http_503 · 1 attempt( · |$)/);

    // No report ever comes. An hour past its send_by, after the scheduled check's upkeep and a sweep of
    // retries, it is still unconfirmed: not sent again, and still never called "not sent" or failed.
    clock = ist('2026-10-15 19:30');
    await quietly(async () => {
      await smsUpkeep(app.deps);
      await retryDueSms(app.deps);
    });
    const after = await clinicView(owner, id);
    expect(after.raw).toMatchObject({ status: 'unconfirmed', error: 'http_503', failed_at: null });
    expect(after.sms).toMatchObject({ status: 'unconfirmed', failure: null, stuck: null });
    expect(after.words).toBe(SMS_UNCONFIRMED_TEXT);
    expect(after.words).not.toMatch(/not sent|failed|never reached/i);
    expect(after.smsStatus).toBeNull();
    expect(app.sms.requestsTo(phone)).toHaveLength(1);
  });

  it('lets a later delivery report settle it: delivered, or not delivered, never "not sent"', async () => {
    const cases = [
      { fields: { Status: 'sent', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20005' }, status: 'delivered', failure: null, error: null, words: /^Delivered \(.+\)\.$/ },
      {
        fields: { Status: 'failed', DetailedStatus: 'FAILED_EXPIRED', DetailedStatusCode: '23050' },
        status: 'failed',
        failure: 'not_delivered',
        error: 'FAILED_EXPIRED',
        words: /^Not delivered \(.+\): Exotel took it, then reported that it didn't reach the phone\.$/,
      },
    ] as const;
    for (const c of cases) {
      const { owner, id, sms, adminView } = await phoneBooking({ failFirstSend: timeoutError() });
      const before = await clinicView(owner, id);
      expect(before.raw, c.status).toMatchObject({ status: 'unconfirmed', error: 'timeout' });
      expect(before.words, c.status).toBe(SMS_UNCONFIRMED_TEXT);

      // Exotel's report, on the message's own signed URL, names the SmsSid Kartha never read.
      clock = ist('2026-10-15 18:09');
      const smsSid = `sms_late_report_${++counter}`;
      expect((await report((await sms()).id, { SmsSid: smsSid, ...c.fields })).status, c.status).toBe(200);
      const settled = await clinicView(owner, id);
      expect(settled.raw, c.status).toMatchObject({ status: c.status, provider_ref: smsSid, error: c.error });
      expect(settled.sms, c.status).toMatchObject({ status: c.status, failure: c.failure, stuck: null });
      expect(settled.words, c.status).toMatch(c.words);
      const theirs = await adminView();
      expect(theirs.admin, c.status).toMatchObject({ smsSid, error: c.error, providerStatus: c.fields.DetailedStatus });
      expect(smsAdminDetail(theirs, asIs), c.status).toMatch(
        c.failure
          ? new RegExp(`^SmsSid ${smsSid} · Exotel: FAILED_EXPIRED 23050 · not delivered, by Exotel's delivery report · reason code FAILED_EXPIRED · 1 attempt`)
          : new RegExp(`^SmsSid ${smsSid} · Exotel: DELIVERED_TO_HANDSET 20005 · 1 attempt`),
      );
    }
  });
});

describe('an SMS Exotel refused, and one that never reached Exotel', () => {
  it('tells them apart, for the clinic and for Kartha', async () => {
    // Exotel answered 400: it refused the SMS.
    const refused = await phoneBooking({ failFirstSend: badRequest() });
    const r = await clinicView(refused.owner, refused.id);
    expect(r.raw).toMatchObject({ status: 'failed', error: 'http_400', provider_ref: null, attempts: 1 });
    expect(r.sms).toMatchObject({ status: 'failed', failure: 'refused', failedAt: expect.any(String), stuck: null });
    expect(r.words).toMatch(/^Not sent \(.+\): Exotel refused it\.$/);
    expect(r.smsStatus).toBe('failed');
    expect(smsAdminDetail(await refused.adminView(), asIs)).toMatch(/^refused: Exotel answered 400 \(bad request\) · reason code http_400 · 1 attempt( · |$)/);

    // No connection, three times: not one request reached Exotel.
    const unreached = await phoneBooking({ failFirstSend: connectionError('ECONNREFUSED') });
    const pending = await clinicView(unreached.owner, unreached.id);
    expect(pending.raw).toMatchObject({ status: 'retry', error: 'no_connection', attempts: 1 });
    expect(pending.sms).toMatchObject({ status: 'retry', failure: null, stuck: null });
    expect(pending.words).toBe(NOT_YET);
    expect(pending.smsStatus).toBeNull();
    const retrying = await unreached.adminView();
    const nextAttempt = iso(new Date(ist('2026-10-15 18:05').getTime() + 30_000));
    expect(retrying.admin).toMatchObject({ error: 'no_connection', attempts: 1, nextAttemptAt: nextAttempt, sendBy: iso(ist('2026-10-15 18:30')) });
    const line = smsAdminDetail(retrying, asIs);
    expect(line).toMatch(/^trying again: Kartha couldn't connect to Exotel \(no address, or the connection was refused\) · reason code no_connection · 1 attempt · /);
    expect(line).toContain(` · next attempt due ${nextAttempt} · send_by ${iso(ist('2026-10-15 18:30'))}`);

    await quietly(async () => {
      later(30_000);
      app.sms.failNext(connectionError('ENOTFOUND'));
      await retryDueSms(app.deps);
      expect((await clinicView(unreached.owner, unreached.id)).raw).toMatchObject({ status: 'retry', attempts: 2 });
      later(120_000);
      app.sms.failNext(connectionError('EAI_AGAIN'));
      await retryDueSms(app.deps);
    });
    const ended = await clinicView(unreached.owner, unreached.id);
    expect(ended.raw).toMatchObject({ status: 'failed', error: 'no_connection', attempts: 3, provider_ref: null });
    expect(ended.sms).toMatchObject({ status: 'failed', failure: 'not_sent', failedAt: expect.any(String) });
    expect(ended.words).toMatch(NEVER_REACHED);
    expect(ended.words).not.toMatch(/refused/);
    expect(app.sms.to(unreached.phone)).toEqual([]);
    expect(smsAdminDetail(await unreached.adminView(), asIs)).toMatch(
      /^never sent: Kartha couldn't connect to Exotel \(no address, or the connection was refused\) · reason code no_connection · 3 attempts( · |$)/,
    );
  });

  it("agrees with Exotel's client on what is a refusal, so nothing Exotel may have taken is called refused or unsent", async () => {
    for (const status of [301, 302, 307, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504]) {
      const sender = createBookingSmsSender(TEST_NOTIFY_CONFIG.bookingSms!, async () => new Response('{}', { status }));
      const result = await sender.send('+919845100099', 'x');
      if (result.ok) throw new Error(`HTTP ${status} was taken as accepted`);
      const failed = smsFailure(result.reason, null);
      // An uncertain answer leaves the SMS unconfirmed, never failed; a definite one is a refusal.
      if (result.uncertain) expect(failed, `${status}`).toBe('other');
      else expect(failed, `${status}`).toBe('refused');
      expect(smsReasonText(result.reason, result.uncertain ? 'unconfirmed' : 'failed'), `${status}`).not.toBe("a reason this version doesn't name");
    }
    // Exotel's answer can say the SMS failed at once: a refusal too.
    for (const answer of ['failed', 'failed-dnd']) {
      const sender = createBookingSmsSender(TEST_NOTIFY_CONFIG.bookingSms!, async () => Response.json({ SMSMessage: { Sid: 'sms_refused_1', Status: answer } }));
      const result = await sender.send('+919845100099', 'x');
      if (result.ok) throw new Error(`"${answer}" was taken as accepted`);
      expect(smsFailure(result.reason, null), answer).toBe('refused');
    }
  });

  it('works out why a failed SMS failed from its reason code and SmsSid', () => {
    expect(smsFailure('FAILED_EXPIRED', 'sms_1')).toBe('not_delivered');
    expect(smsFailure('failed', 'sms_1')).toBe('not_delivered');
    for (const code of ['http_400', 'http_401', 'http_403', 'http_404', 'http_422', 'failed', 'failed_dnd']) expect(smsFailure(code, null), code).toBe('refused');
    for (const code of ['no_connection', 'send_error', 'out_of_time', 'retry_window_passed', 'sms_switched_off']) expect(smsFailure(code, null), code).toBe('not_sent');
    expect(smsFailure('call_end_unverified', null)).toBe('call_end_unverified');
    expect(smsFailure('booking_changed', null)).toBe('booking_changed');
    // Never recorded with `failed` (an SMS Exotel may have taken is unconfirmed), or unknown: only "failed".
    for (const code of ['http_429', 'http_503', 'http_500', 'timeout', 'network_error', 'no_message_id', 'something_new', null]) expect(smsFailure(code, null), String(code)).toBe('other');
  });
});

describe("an SMS stuck where Kartha's next check ends it", () => {
  it('waiting past its send_by: never sent, as the upkeep then records it', async () => {
    const { owner, id, adminView } = await phoneBooking({ keepLive: true });
    clock = ist('2026-10-15 18:30'); // its send_by: not past yet
    await quietly(() => smsUpkeep(app.deps));
    const atDeadline = await clinicView(owner, id);
    expect(atDeadline.sms).toMatchObject({ status: 'waiting', stuck: null });
    expect(atDeadline.words).toBe('Waiting for the call to end: it is sent once Exotel reports the call over.');

    later(1_000);
    const stuck = await clinicView(owner, id);
    expect(stuck.raw).toMatchObject({ status: 'waiting' });
    expect(stuck.sms).toMatchObject({ status: 'waiting', stuck: 'past_send_by', failure: null });
    expect(stuck.words).toBe(CALL_END_UNVERIFIED);
    expect(smsAdminDetail(await adminView(), asIs)).toMatch(
      /^past its send_by, never sent: Kartha's next check records it failed \(call_end_unverified\) · 0 attempts · send_by /,
    );

    await quietly(() => smsUpkeep(app.deps));
    const ended = await clinicView(owner, id);
    expect(ended.raw).toMatchObject({ status: 'failed', error: 'call_end_unverified' });
    expect(ended.sms).toMatchObject({ status: 'failed', failure: 'call_end_unverified', stuck: null });
    expect(ended.words).toBe(CALL_END_UNVERIFIED);
    expect(ended.smsStatus).toBe('failed');
  });

  it('waiting to try again past its send_by: never reached Exotel, and never will', async () => {
    const { owner, id, adminView } = await phoneBooking({ failFirstSend: connectionError('ECONNREFUSED') });
    expect((await clinicView(owner, id)).words).toBe(NOT_YET);
    clock = ist('2026-10-15 18:30');
    expect((await clinicView(owner, id)).sms.stuck).toBeNull();

    later(1_000);
    const stuck = await clinicView(owner, id);
    expect(stuck.raw).toMatchObject({ status: 'retry', error: 'no_connection' });
    expect(stuck.sms).toMatchObject({ status: 'retry', stuck: 'past_send_by', failure: null });
    expect(stuck.words).toMatch(NEVER_REACHED);
    const theirs = smsAdminDetail(await adminView(), asIs);
    expect(theirs).toMatch(
      /^past its send_by, never sent: Kartha's next check records it failed \(retry_window_passed\); last attempt: Kartha couldn't connect to Exotel \(no address, or the connection was refused\) · reason code no_connection · 1 attempt · send_by /,
    );
    expect(theirs).not.toMatch(/next attempt due/);

    await quietly(() => smsUpkeep(app.deps));
    const ended = await clinicView(owner, id);
    expect(ended.raw).toMatchObject({ status: 'failed', error: 'retry_window_passed' });
    expect(ended.sms).toMatchObject({ status: 'failed', failure: 'not_sent', stuck: null });
    expect(ended.words).toMatch(NEVER_REACHED);
    expect(ended.smsStatus).toBe('failed');
  });

  it(`still sending ${SMS_SENDING_STALE_MS / 60_000} minutes after it was claimed: cut off, so it may have been sent, and is never sent again`, async () => {
    const { owner, phone, id, sms, adminView } = await phoneBooking({ failFirstSend: connectionError('ECONNREFUSED') });
    // A run claims its second attempt, then stops before it records anything (its function call ended).
    const claimedAt = later(30_000);
    expect(await claimRetry(app.deps, (await sms()).id, claimedAt)).not.toBeNull();
    const sending = await clinicView(owner, id);
    expect(sending.sms).toMatchObject({ status: 'sending', stuck: null });
    expect(sending.words).toBe('Sending.');
    expect(smsAdminDetail(await adminView(), asIs)).toMatch(/^previous attempt: Kartha couldn't connect to Exotel .* · previous reason code no_connection · 2 attempts · send_by /);

    clock = new Date(claimedAt.getTime() + SMS_SENDING_STALE_MS); // exactly the limit: not cut off yet
    await quietly(() => smsUpkeep(app.deps));
    const atLimit = await clinicView(owner, id);
    expect(atLimit.raw).toMatchObject({ status: 'sending' });
    expect(atLimit.sms.stuck).toBeNull();
    expect(atLimit.words).toBe('Sending.');

    later(1_000);
    const cutOff = await clinicView(owner, id);
    expect(cutOff.raw).toMatchObject({ status: 'sending' });
    expect(cutOff.sms).toMatchObject({ status: 'sending', stuck: 'send_cut_off', failure: null });
    expect(cutOff.words).toBe(SMS_UNCONFIRMED_TEXT);
    expect(smsAdminDetail(await adminView(), asIs)).toMatch(
      /^send cut off, so Exotel may have it: still sending more than 3 minutes after it was claimed; the scheduled check's next upkeep records it unconfirmed \(send_interrupted\), and it is never sent again · previous reason code no_connection · 2 attempts · /,
    );

    await quietly(() => smsUpkeep(app.deps));
    const marked = await clinicView(owner, id);
    expect(marked.raw).toMatchObject({ status: 'unconfirmed', error: 'send_interrupted' });
    expect(marked.sms).toMatchObject({ status: 'unconfirmed', stuck: null, failure: null });
    expect(marked.words).toBe(SMS_UNCONFIRMED_TEXT);
    expect(marked.smsStatus).toBeNull();
    expect(smsAdminDetail(await adminView(), asIs)).toMatch(
      /^unconfirmed, so Exotel may have it: the send was cut off, still sending more than 3 minutes after it was claimed · reason code send_interrupted · 2 attempts( · |$)/,
    );
    // Long after, it is never tried again.
    clock = ist('2026-10-15 20:00');
    await quietly(async () => {
      await smsUpkeep(app.deps);
      await retryDueSms(app.deps);
    });
    expect((await clinicView(owner, id)).raw).toMatchObject({ status: 'unconfirmed', error: 'send_interrupted' });
    expect(app.sms.requestsTo(phone)).toHaveLength(1);
  });
});

describe('a database without the sms_messages table (before migration 0006)', () => {
  it('still shows bookings, with no SMS', async () => {
    const bare = await createTestApp({ now: () => clock });
    try {
      clock = ist('2026-10-15 09:00');
      await bare.t.db.query('DROP TABLE sms_messages');
      const clinic = await createClinic(bare.t.db);
      const owner = await signInAsOwnerOf(bare, clinic.businessId, 'no-sms-table@clinic.example');
      const doctorId = Object.values(clinic.doctors)[0];
      const made = await owner.post('/api/appointments', { doctorId, date: '2026-10-16', token: 1, status: 'booked', phone: '98450 48888' });
      expect(made.status).toBe(201);
      const detail = await owner.get(`/api/appointments/${made.body.appointment.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({ appointment: { id: made.body.appointment.id }, sms: null });
    } finally {
      await bare.stop();
    }
  });
});

describe("the dialog's words for the SMS", () => {
  const format = (at: string) => `[${at}]`;
  const base: BookingSms = {
    status: 'accepted',
    provider: 'exotel',
    recordedAt: 'r',
    callEndedAt: 'e',
    sentAt: 's',
    deliveredAt: null,
    failedAt: null,
    failure: null,
    stuck: null,
  };
  const admin: NonNullable<BookingSms['admin']> = {
    smsSid: null,
    error: null,
    providerStatus: null,
    providerCode: null,
    attempts: 1,
    nextAttemptAt: null,
    sendBy: 'b',
    callChecks: 0,
    callStatus: null,
    callEndVia: null,
    callCheckError: null,
  };

  it('claims no more than Kartha knows', () => {
    expect(smsSummary(base, 'accepted', format)).toBe('Sent to Exotel ([s]); no delivery report yet.');
    expect(smsSummary({ ...base, status: 'delivered', deliveredAt: 'd' }, 'accepted', format)).toBe('Delivered ([d]).');
    expect(smsSummary({ ...base, status: 'waiting', callEndedAt: null, sentAt: null }, null, format)).toBe(
      'Waiting for the call to end: it is sent once Exotel reports the call over.',
    );
    expect(smsSummary({ ...base, status: 'sending', sentAt: null }, null, format)).toBe('Sending.');
    expect(smsSummary({ ...base, status: 'retry', sentAt: null }, null, format)).toBe(NOT_YET);
    expect(smsSummary({ ...base, status: 'failed', failure: 'not_delivered', failedAt: 'f' }, 'failed', format)).toMatch(/^Not delivered \(\[f\]\): Exotel took it/);
    expect(smsSummary({ ...base, status: 'failed', failure: 'refused', sentAt: null, failedAt: 'f' }, 'failed', format)).toBe('Not sent ([f]): Exotel refused it.');
    expect(smsSummary({ ...base, status: 'failed', failure: 'call_end_unverified', sentAt: null }, 'failed', format)).toBe(CALL_END_UNVERIFIED);
    expect(smsSummary({ ...base, status: 'failed', failure: 'booking_changed', sentAt: null }, 'failed', format)).toMatch(/^Not sent: the booking changed/);
    expect(smsSummary({ ...base, status: 'failed', failure: 'not_sent', sentAt: null, failedAt: 'f' }, 'failed', format)).toBe(
      'Not sent ([f]): it never reached Exotel, and Kartha has stopped trying.',
    );
    expect(smsSummary({ ...base, status: 'failed', failure: 'other', sentAt: null, failedAt: 'f' }, 'failed', format)).toBe('Failed ([f]).');
  });

  it('shows an SMS Exotel may have taken exactly so, whatever the reason, and never as unsent or failed', () => {
    expect(SMS_UNCONFIRMED_TEXT).toBe("Exotel didn't confirm this SMS: it may have been sent, and Kartha won't send it again.");
    const unconfirmed = { ...base, status: 'unconfirmed', sentAt: null } as const;
    for (const error of ['timeout', 'network_error', 'http_429', 'http_503', 'http_502', 'http_302', 'http_redirect', 'no_message_id', 'send_error', 'send_interrupted']) {
      const words = smsSummary({ ...unconfirmed, admin: { ...admin, error } }, null, format);
      expect(words, error).toBe(SMS_UNCONFIRMED_TEXT);
      expect(words, error).not.toMatch(/not sent|failed|never reached|refused/i);
    }
    // A send cut off mid-way, before the upkeep marks it.
    expect(smsSummary({ ...base, status: 'sending', sentAt: null, stuck: 'send_cut_off' }, null, format)).toBe(SMS_UNCONFIRMED_TEXT);
  });

  it('says what will become of an SMS past its send_by', () => {
    expect(smsSummary({ ...base, status: 'waiting', callEndedAt: null, sentAt: null, stuck: 'past_send_by' }, null, format)).toBe(CALL_END_UNVERIFIED);
    expect(smsSummary({ ...base, status: 'retry', sentAt: null, stuck: 'past_send_by' }, null, format)).toMatch(NEVER_REACHED);
  });

  it('never shows a message the local mock handled as sent', () => {
    for (const status of ['accepted', 'delivered', 'unconfirmed'] as const) {
      expect(smsSummary({ ...base, provider: 'mock', status }, 'accepted', format)).toBe("Not sent: Kartha's local test mode (mock) sends nothing.");
    }
  });

  it("uses the booking's own record when there is no SMS row, and says nothing when no SMS applies", () => {
    expect(smsSummary(null, 'skipped', format)).toMatch(/^None: booking SMS was off/);
    expect(smsSummary(null, 'failed', format)).toBe('Not sent.');
    expect(smsSummary(null, null, format)).toBeNull();
  });

  it("gives Kartha's admins Exotel's details and the reason explained, and a clinic none", () => {
    expect(smsAdminDetail(base, format)).toBeNull();
    const delivered = { ...admin, smsSid: 'sid-1', providerStatus: 'DELIVERED_TO_HANDSET', providerCode: 20005, callChecks: 3, callStatus: 'completed', callEndVia: 'call_end' };
    expect(smsAdminDetail({ ...base, admin: delivered }, format)).toBe(
      'SmsSid sid-1 · Exotel: DELIVERED_TO_HANDSET 20005 · 1 attempt · 3 call checks (last: completed) · call end found by the call-end check',
    );
    expect(
      smsAdminDetail(
        { ...base, status: 'failed', failure: 'call_end_unverified', sentAt: null, failedAt: 'f', admin: { ...admin, error: 'call_end_unverified', attempts: 0, callChecks: 3, callStatus: 'completed', callCheckError: 'timeout' } },
        format,
      ),
    ).toBe(
      "never sent: Exotel didn't confirm, within 25 minutes of the booking, that the call had ended · reason code call_end_unverified · 0 attempts · 3 call checks (last: completed) · last call check failed: timeout",
    );
    expect(smsAdminDetail({ ...base, status: 'retry', sentAt: null, admin: { ...admin, error: 'out_of_time', nextAttemptAt: 'n' } }, format)).toBe(
      "trying again: too little of the function call's time was left to ask Exotel · reason code out_of_time · 1 attempt · next attempt due [n] · send_by [b]",
    );
    expect(smsAdminDetail({ ...base, status: 'waiting', callEndedAt: null, sentAt: null, admin: { ...admin, attempts: 0 } }, format)).toBe('0 attempts · send_by [b]');
    expect(smsAdminDetail({ ...base, status: 'failed', failure: 'other', sentAt: null, failedAt: 'f', admin: { ...admin, error: 'something_new' } }, format)).toBe(
      "failed: a reason this version doesn't name · reason code something_new · 1 attempt",
    );
  });

  it('explains every reason code the backend records, for unconfirmed and other SMS, with its own numbers', () => {
    const minutes = (ms: number) => ms / 60_000;
    const cases: [string, SmsStatus, string][] = [
      // Unconfirmed: Exotel may have taken it.
      ['timeout', 'unconfirmed', `Exotel's answer didn't come within ${EXOTEL_SMS_TIMEOUT_MS / 1000} seconds`],
      ['network_error', 'unconfirmed', 'the connection broke after the request went out'],
      ['http_429', 'unconfirmed', 'Exotel answered 429 (too many requests)'],
      ['http_503', 'unconfirmed', 'Exotel answered 503 (throttled, or the service down)'],
      ['http_500', 'unconfirmed', 'Exotel answered 500 (a server error)'],
      ['http_504', 'unconfirmed', 'Exotel answered 504 (a server error)'],
      ['http_302', 'unconfirmed', 'Exotel answered 302 (a redirect, which Kartha never follows)'],
      ['http_redirect', 'unconfirmed', 'Exotel answered with a redirect, which Kartha never follows'],
      ['no_message_id', 'unconfirmed', "Exotel's answer had no message id Kartha could read"],
      ['send_error', 'unconfirmed', 'an error in Kartha once the request to Exotel had started'],
      ['send_interrupted', 'unconfirmed', `the send was cut off, still sending more than ${minutes(SMS_SENDING_STALE_MS)} minutes after it was claimed`],
      // Never reached Exotel: tried again, or ended.
      ['no_connection', 'retry', "Kartha couldn't connect to Exotel (no address, or the connection was refused)"],
      ['send_error', 'retry', 'an error in Kartha before the request to Exotel started'],
      ['send_error', 'failed', 'an error in Kartha before the request to Exotel started'],
      ['out_of_time', 'retry', "too little of the function call's time was left to ask Exotel"],
      ['retry_window_passed', 'failed', `the ${minutes(SMS_RETRY_WINDOW_MS)} minutes after the booking ran out before the next attempt`],
      ['sms_switched_off', 'failed', 'booking SMS was switched off when it was due'],
      ['call_end_unverified', 'failed', `Exotel didn't confirm, within ${minutes(SMS_RETRY_WINDOW_MS)} minutes of the booking, that the call had ended`],
      ['booking_changed', 'failed', 'the booking changed or was cancelled first'],
      // Refused by Exotel.
      ['http_400', 'failed', 'Exotel answered 400 (bad request)'],
      ['http_401', 'failed', "Exotel answered 401 (the account's credentials or permissions)"],
      ['http_403', 'failed', "Exotel answered 403 (the account's credentials or permissions)"],
      ['http_404', 'failed', 'Exotel answered 404 (a wrong URL or account)'],
      ['http_422', 'failed', 'Exotel answered 422'],
      ['failed', 'failed', "Exotel's answer said failed"],
      ['failed_dnd', 'failed', "Exotel's answer said failed-dnd (Do Not Disturb)"],
      // Anything else.
      ['something_new', 'failed', "a reason this version doesn't name"],
    ];
    for (const [code, status, text] of cases) expect(smsReasonText(code, status), `${code} (${status})`).toBe(text);
  });
});
