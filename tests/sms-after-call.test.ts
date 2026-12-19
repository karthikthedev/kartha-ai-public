/**
 * The owner's rule (2 Dec 2026): a booking's confirmation SMS goes only after the caller's call has ended,
 * as Exotel's Call Details reports it (a final status and an EndTime). Every Exotel answer here comes from
 * the scripted fake (tests/helpers/fake-notify.ts): nothing reaches a real provider, and nothing here shows
 * what a live Exotel call really reports. That needs a live test call (docs/INTEGRATIONS.md).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { exotelQuery } from '../src/server/booking/call-flow.ts';
import {
  CALL_END_WATCH_MS,
  fitsIn,
  loggableError,
  READ_BACK_WATCH_MS,
  reconcileBookingSms,
  SCHEDULED_CHECK_CALL_WINDOW_MS,
  SCHEDULED_UPKEEP_CALL_WINDOW_MS,
  scheduledRunBudget,
  scheduledSmsCheck,
  sendIfCallEnded,
  STEP_MS,
  watchCallEnd,
} from '../src/server/booking/confirm.ts';
import { claimAfterCall, smsCallbackSignature, SMS_RETRY_WINDOW_MS, SMS_SENDING_STALE_MS, stillWaiting } from '../src/server/booking/sms-log.ts';
import { loadNotifyConfig } from '../src/server/config.ts';
import { DatabaseDeadlineError, MIN_QUERY_MS, one, type Database, type Queryable } from '../src/server/db/client.ts';
import { createExotelCallStatusChecker, exotelTime, isExotelTime, readCallDetails } from '../src/server/notify/calls.ts';
import { createNotifier } from '../src/server/notify/index.ts';
import { createTestApp, EXOTEL_SECRET, ORIGIN, type TestApp } from './helpers/app.ts';
import { createClinic, ist, phoneCall, type TestClinic } from './helpers/booking.ts';
import { startTestDatabase } from './helpers/database.ts';
import { connectionError, notifyNetwork, TEST_NOTIFY_CONFIG } from './helpers/fake-notify.ts';

let app: TestApp;
let clock = ist('2026-10-15 18:05');
beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
});
afterEach(async () => {
  await app.settle();
  app.sleeps.length = 0;
  app.duringSleep.run = undefined;
  app.sms.recentCalls = 'some';
  app.sms.listedCalls.length = 0;
});
afterAll(async () => {
  await app?.stop();
});

type Row = {
  id: string;
  provider: string;
  status: string;
  attempts: number;
  error: string | null;
  call_sid: string | null;
  next_check_at: Date | null;
  call_checks: number;
  call_status: string | null;
  call_check_error: string | null;
  call_end_signal_at: Date | null;
  call_ended_at: Date | null;
  call_end_via: string | null;
  call_end_time: string | null;
  sent_at: Date | null;
  next_attempt_at: Date | null;
  created_at: Date;
  send_by: Date;
};

async function smsRow(clinic: TestClinic): Promise<Row> {
  const { rows } = await app.t.db.query<Row>(`SELECT * FROM sms_messages WHERE business_id = $1`, [clinic.businessId]);
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function booking(clinic: TestClinic) {
  const { rows } = await app.t.db.query<{ token: number; status: string; sms_status: string | null; confirmation_started_at: Date | null; created_at: Date }>(
    `SELECT token, status, sms_status, confirmation_started_at, created_at FROM appointments WHERE business_id = $1`,
    [clinic.businessId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** A minute on, then the scheduled check, as netlify/functions/sms-reconcile.mts runs it every minute. */
async function nextMinute() {
  clock = new Date(clock.getTime() + 60_000);
  return scheduledSmsCheck(app.deps);
}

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

/** Requests one Exotel step directly, as Exotel would. */
const step = (call: { callSid: string; from: string; to: string }, name: string) => app.handler(new Request(`${ORIGIN}/api/exotel/${EXOTEL_SECRET}/${name}?${exotelQuery(call, null)}`));

/** The app's dependencies with a database that fails the test if it is touched at all. */
function untouchable() {
  const refuse = () => {
    throw new Error('the database must not be touched');
  };
  return { ...app.deps, db: { query: refuse, transaction: refuse, close: async () => {} } as unknown as Database };
}

/**
 * A phone booking whose confirmation the call's own requests couldn't record: the database refuses new SMS
 * rows all through the call, which still books and reads the booking back as usual. Returns the call, what
 * the caller heard and what was logged.
 */
async function bookWithoutConfirmation(clinic: TestClinic, from: string) {
  const guard = (q: Queryable): Queryable => ({
    query: ((text: string, values?: unknown[]) => (/INSERT INTO sms_messages/.test(text) ? Promise.reject(new Error('sms_messages refused')) : q.query(text, values))) as Queryable['query'],
  });
  const db = app.t.db as Database;
  const refusing: Database = { ...guard(db), transaction: (fn) => db.transaction((tx) => fn(guard(tx))), close: () => db.close() };
  let made: Awaited<ReturnType<typeof phoneCall>> | undefined;
  const logged = await quietly(async () => {
    made = await phoneCall({ ...app, handler: createApp({ ...app.deps, db: refusing }) }, clinic, ['1', '1', ''], from);
  });
  return { ...made!, logged };
}

describe('the confirmation SMS waits for the end of the call', () => {
  it('sends nothing while Exotel reports the call live, however often it is checked, and sends once it reports the call over', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Live Call Clinic' });
    const from = '+919845200001';
    const { call, heard } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    expect(heard[2]).toContain('We will send these details to your phone by SMS.');
    await app.settle(); // both watches: every check finds the call in progress
    expect(app.sms.to(from)).toEqual([]);
    expect(app.sms.callLookups.filter((sid) => sid === call.callSid)).toHaveLength(READ_BACK_WATCH_MS.length + CALL_END_WATCH_MS.length);
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', attempts: 0, call_sid: call.callSid, call_status: 'in-progress', call_checks: 8, call_ended_at: null, sent_at: null });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: null });

    // The scheduled check keeps asking, minute by minute, while the call goes on.
    expect(await nextMinute()).toBe('checked');
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toEqual([]);
    expect((await smsRow(clinic)).call_checks).toBe(10);

    app.sms.endCall(call.callSid, '2026-10-15 18:07:12');
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({
      status: 'accepted',
      attempts: 1,
      call_status: 'completed',
      call_end_via: 'scheduled',
      call_end_time: '2026-10-15 18:07:12',
      call_ended_at: clock,
      next_check_at: null,
      call_check_error: null,
    });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: 'accepted' });
    // Never again, however often the checks run.
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it("doesn't count a call as over on a final status without a real EndTime (Exotel fills it in later)", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'No EndTime Clinic' });
    const from = '+919845200002';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    app.sms.endCall(call.callSid, null); // completed, no EndTime yet
    await app.settle();
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', call_status: 'completed', call_ended_at: null });
    for (const placeholder of ['', '0000-00-00 00:00:00', '1970-01-01 05:30:00', 'soon']) {
      app.sms.endCall(call.callSid, placeholder);
      expect(await nextMinute(), placeholder).toBe('checked');
    }
    expect(app.sms.to(from)).toEqual([]);
    app.sms.endCall(call.callSid, '2026-10-15 18:09:30');
    await nextMinute();
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', call_end_time: '2026-10-15 18:09:30' });
  });

  it("sends after a caller who hangs up during the read-back: the read-back's own watch finds the call over", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Early Hang-up Clinic' });
    const from = '+919845200003';
    const { end } = await phoneCall(app, clinic, ['1', '1'], from);
    expect(end).toEqual({ type: 'hangup', reason: 'caller' });
    await app.settle();
    expect(app.sms.to(from)).toHaveLength(1);
    // The call-end step never came: the flow didn't reach it.
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', call_end_via: 'read_back', call_end_signal_at: null });
  });

  it("takes the call-end step as a sign only, and sends once Exotel's Call Details confirms the end", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Signal Clinic' });
    const from = '+919845200004';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', call_end_signal_at: clock });
    // Exotel reports the call live all through the read-back's watch; it ends during the call-end step's first wait.
    app.duringSleep.run = async (ms) => {
      if (ms === CALL_END_WATCH_MS[0]) app.sms.endCall(call.callSid);
    };
    await app.settle();
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', call_end_via: 'call_end' });
  });

  it('sends once however many checks find the call over at the same moment; a repeated call-end step changes nothing', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Many Checks Clinic' });
    const from = '+919845200005';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    const signalled = (await smsRow(clinic)).call_end_signal_at;
    clock = new Date(clock.getTime() + 5_000);
    expect((await step(call, 'call-end')).status).toBe(200); // Exotel repeats the request
    expect((await smsRow(clinic)).call_end_signal_at).toEqual(signalled); // the first sign stays

    app.sms.endCall(call.callSid);
    const record = (await stillWaiting(app.deps, (await smsRow(clinic)).id))!;
    const outcomes = await Promise.all([
      sendIfCallEnded(app.deps, record, 'read_back', {}),
      sendIfCallEnded(app.deps, record, 'call_end', {}),
      sendIfCallEnded(app.deps, record, 'scheduled', {}),
      reconcileBookingSms({ ...app.deps, now: () => new Date(clock.getTime() + 60_000) }),
    ]);
    expect(outcomes.slice(0, 3).filter((outcome) => outcome === 'sent').length).toBeLessThanOrEqual(1);
    await app.settle(); // the step watches find nothing left waiting
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', attempts: 1 });
  });

  it('never sends once the send window passes without Exotel confirming the end of the call; the booking keeps its token', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Unverified Clinic' });
    const from = '+919845200006';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    clock = new Date(clock.getTime() + SMS_RETRY_WINDOW_MS - 60_000);
    expect(await scheduledSmsCheck(app.deps)).toBe('checked');
    expect((await smsRow(clinic)).status).toBe('waiting');

    clock = new Date(clock.getTime() + 2 * 60_000);
    const warned = await quietly(() => scheduledSmsCheck(app.deps));
    expect(warned).toMatch(/SMS [0-9a-f-]{36} not sent: Exotel never confirmed that the call had ended within 25 minutes of the booking \(call_end_unverified\)/);
    expect(warned).not.toContain(from.slice(3));
    expect(await smsRow(clinic)).toMatchObject({ status: 'failed', attempts: 0, error: 'call_end_unverified', next_check_at: null, call_ended_at: null, sent_at: null });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: 'failed' });

    // A late answer from Exotel changes nothing.
    app.sms.endCall(call.callSid);
    await nextMinute();
    expect(await watchCallEnd(app.deps, (await smsRow(clinic)).id, 'read_back', READ_BACK_WATCH_MS)).toBe('done');
    expect(app.sms.to(from)).toEqual([]);
  });

  it("keeps waiting when Exotel's Call Details gives no usable answer, and records why", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'No Answer Clinic' });
    const from = '+919845200007';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from);
    for (let i = 0; i < READ_BACK_WATCH_MS.length + CALL_END_WATCH_MS.length; i++) app.sms.failNextCallLookup();
    expect(await quietly(() => app.settle())).toMatch(/Exotel's Call Details gave no answer \(http_500\); the message keeps waiting/);
    expect(app.sms.to(from)).toEqual([]);
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', call_check_error: 'http_500' });

    // An answer about another call, or one that can't be read, is no answer either.
    app.sms.failNextCallLookup(Response.json({ Call: { Sid: 'someone_elses_call', Status: 'completed', EndTime: '2026-10-15 18:07:00' } }));
    await quietly(() => nextMinute());
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', call_check_error: 'other_call' });
    app.sms.failNextCallLookup(new Response('<html>', { status: 200 }));
    await quietly(() => nextMinute());
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', call_check_error: 'unreadable_answer' });

    await nextMinute();
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', call_check_error: null, call_end_via: 'scheduled', call_sid: call.callSid });
  });

  it("records a confirmation the call's own requests couldn't, and the booking and the call go on regardless", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Missed Queue Clinic' });
    const from = '+919845200008';
    // While the database refuses new SMS rows, the call books and reads the booking back as usual.
    const { heard, logged } = await bookWithoutConfirmation(clinic, from);
    expect(heard[2]).toMatch(/^Your token with Doctor .+? is booked\. Token number \d+/);
    expect(logged).toMatch(/the SMS confirmation for appointment [0-9a-f-]{36} could not be recorded yet: Error: sms_messages refused/);
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: null, confirmation_started_at: null });
    await app.settle(); // nothing waits, so the watches have nothing to do

    // The scheduled check records it, and sends it at its next check: the call is over.
    expect(await nextMinute()).toBe('checked');
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting' });
    expect(app.sms.to(from)).toEqual([]);
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', call_end_via: 'scheduled' });
  });

  it('answers the call-end step at once and defers nothing when no confirmation waits, and refuses another clinic its calls', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await createClinic(app.t.db, { name: 'Call-end Clinic A' });
    const b = await createClinic(app.t.db, { name: 'Call-end Clinic B' });
    const call = { callSid: 'CAcallend000001', from: '+919845200009', to: a.exophone };
    expect((await step(call, 'call-end')).status).toBe(404); // no call started
    // Not one of the greetings in 20 that defer housekeeping (exotel.ts), so "defers nothing" is about the call-end step.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect((await step(call, 'menu').finally(() => random.mockRestore())).status).toBe(200);
    expect((await step(call, 'call-end')).status).toBe(200); // no booking on this call
    expect(app.pendingWork()).toBe(0);
    expect((await step({ ...call, to: b.exophone }, 'call-end')).status).toBe(404);
  });
});

describe('the scheduled check', () => {
  it("opens no database connection while booking SMS is off or Exotel had no recent incoming call, and waits when Exotel can't say", async () => {
    clock = ist('2026-10-15 18:05');
    expect(await scheduledSmsCheck({ ...untouchable(), notify: { ...app.deps.notify, bookingSms: null, callStatus: null } })).toBe('off');
    app.sms.recentCalls = 'none';
    expect(await scheduledSmsCheck(untouchable())).toBe('no_recent_calls');
    app.sms.recentCalls = 'error';
    let result = '';
    expect(await quietly(async () => void (result = await scheduledSmsCheck(untouchable())))).toMatch(/couldn't ask Exotel for recent calls/);
    expect(result).toBe('exotel_unavailable');
    // What it asked Exotel's Bulk Call Details: incoming calls created in the last 40 minutes (and up to 5
    // ahead, for clock drift), both ends on Exotel's clock, India time.
    expect(SCHEDULED_CHECK_CALL_WINDOW_MS).toBe(40 * 60_000);
    expect(Object.fromEntries(app.sms.callLists.at(-1)!)).toEqual({ Direction: 'inbound', PageSize: '1', DateCreated: 'gte:2026-10-15 17:25:00;lte:2026-10-15 18:10:00' });

    app.sms.recentCalls = 'some';
    expect(await scheduledSmsCheck(app.deps)).toBe('checked');
  });

  it('with the offline mock (local development only), counts a call as over only after its call-end step', async () => {
    const problems: string[] = [];
    const notify = loadNotifyConfig((name) => ({ BOOKING_SMS_PROVIDER: 'mock', BOOKING_SMS_ENABLED: 'true' })[name], problems);
    expect(problems).toEqual([]);
    expect(notify.bookingSms).toMatchObject({ provider: 'mock', callStatus: 'mock' });
    const network: typeof fetch = async (input) => {
      throw new Error(`No request may leave with the mock: ${String(input)}`);
    };
    const deps = { ...app.deps, config: { ...app.config, notify }, notify: createNotifier(notify, network) };
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Mock Early Clinic' });
    await phoneCall({ ...app, handler: createApp(deps) }, clinic, ['1', '1'], '+919845200010'); // hangs up during the read-back
    await app.settle();
    expect(await smsRow(clinic)).toMatchObject({ provider: 'mock', status: 'waiting', call_status: 'in-progress' });
    clock = new Date(clock.getTime() + SMS_RETRY_WINDOW_MS + 60_000);
    await quietly(() => scheduledSmsCheck(deps));
    expect(await smsRow(clinic)).toMatchObject({ status: 'failed', error: 'call_end_unverified' });
  });
});

describe("the scheduled check's window: incoming calls from the last 40 minutes, on Exotel's clock (India time)", () => {
  it('reads an instant in India time without moving it', () => {
    // One instant, however it is written, to the second (rounded down).
    for (const at of [ist('2026-10-15 18:05'), new Date('2026-10-15T12:35:00Z'), new Date('2026-10-15T12:35:00.999Z')]) {
      expect(exotelTime(at)).toBe('2026-10-15 18:05:00');
    }
    // India's midnight comes at 18:30 UTC, and its hour is written 00, never 24.
    expect(exotelTime(new Date('2026-10-15T18:29:59.999Z'))).toBe('2026-10-15 23:59:59');
    expect(exotelTime(new Date('2026-10-15T18:30:00Z'))).toBe('2026-10-16 00:00:00');
    // The end of the live test's first call (2 Dec 2026): Kartha's clock, and the EndTime Exotel gave.
    const ended = new Date('2026-12-02T16:44:32.779Z');
    expect(exotelTime(ended)).toBe('2026-12-02 22:14:32');
    // Read back as India time, the text is the same instant, to the second.
    expect(new Date(`${exotelTime(ended).replace(' ', 'T')}+05:30`).getTime()).toBe(Math.floor(ended.getTime() / 1000) * 1000);
  });

  it("asks for the calls created from 40 minutes ago to 5 minutes ahead, both ends in India time, past India's and UTC's midnights", async () => {
    const filterAt = async (now: Date) => {
      const asked: URLSearchParams[] = [];
      const checker = createExotelCallStatusChecker(TEST_NOTIFY_CONFIG.bookingSms!, async (input) => {
        asked.push(new URL(String(input)).searchParams);
        return Response.json({ Calls: [] });
      });
      expect(await checker.recentIncomingCalls(now, SCHEDULED_CHECK_CALL_WINDOW_MS)).toBe(false);
      expect(asked).toHaveLength(1);
      return asked[0].get('DateCreated');
    };
    expect(await filterAt(ist('2026-10-15 18:05'))).toBe('gte:2026-10-15 17:25:00;lte:2026-10-15 18:10:00');
    // Just past India's midnight, while it is still the 15th in UTC.
    expect(await filterAt(new Date('2026-10-15T18:50:30.900Z'))).toBe('gte:2026-10-15 23:40:30;lte:2026-10-16 00:25:30');
    // Just past UTC's midnight (05:45 in India): written as UTC, the start would have read 2026-10-15 23:35:00.
    expect(await filterAt(new Date('2026-10-16T00:15:00Z'))).toBe('gte:2026-10-16 05:05:00;lte:2026-10-16 05:50:00');
    expect(await filterAt(ist('2027-01-01 00:10'))).toBe('gte:2026-12-31 23:30:00;lte:2027-01-01 00:15:00');
  });

  it('opens the database for a call created up to 40 minutes ago, not a second earlier, and never for older calls', async () => {
    clock = ist('2026-10-15 18:05');
    app.sms.recentCalls = 'listed';
    const listOnly = (...created: string[]) => app.sms.listedCalls.splice(0, app.sms.listedCalls.length, ...created);
    // 40 minutes and 1 second ago; 6 hours ago (inside the 6 hours 10 minutes the filter took in while its
    // start was written as UTC); yesterday; and a call stamped more than 5 minutes ahead of Kartha's clock.
    for (const created of ['2026-10-15 17:24:59', '2026-10-15 12:05:00', '2026-10-14 18:05:00', '2026-10-15 18:10:01']) {
      listOnly(created);
      expect(await scheduledSmsCheck(untouchable()), created).toBe('no_recent_calls');
    }
    // Exactly 40 minutes ago; a minute ago; up to 5 minutes ahead (clock drift); a recent call beside an old one.
    for (const created of [['2026-10-15 17:25:00'], ['2026-10-15 18:04:00'], ['2026-10-15 18:10:00'], ['2026-10-15 12:05:00', '2026-10-15 17:59:00']]) {
      listOnly(...created);
      expect(await scheduledSmsCheck(app.deps), created.join(', ')).toBe('checked');
    }
    expect(app.sms.callLists.at(-1)!.get('DateCreated')).toBe('gte:2026-10-15 17:25:00;lte:2026-10-15 18:10:00');
  });

  it("recovers a confirmation the call couldn't record while its booking is in its send window, with the booking's send_by", async () => {
    app.sms.recentCalls = 'listed';
    const clinic = await createClinic(app.t.db, { name: 'Recovered In Time Clinic' });
    const from = '+919845200012';
    // Booked at 17:42, a minute into a call that began at 17:41; the call couldn't record the confirmation.
    clock = ist('2026-10-15 17:42');
    const { call } = await bookWithoutConfirmation(clinic, from);
    app.sms.endCall(call.callSid, '2026-10-15 17:42:40');
    expect(await booking(clinic)).toMatchObject({ created_at: ist('2026-10-15 17:42'), confirmation_started_at: null });

    // Until Exotel lists the call, the scheduled check opens no database connection; the booking waits there.
    clock = ist('2026-10-15 18:04');
    expect(await scheduledSmsCheck(untouchable())).toBe('no_recent_calls');

    // Exotel lists the call, by when it began. At 18:05, 23 minutes after the booking, the confirmation is
    // recorded with the booking's limit, 18:07, not 25 minutes from now, and sent at the next check.
    app.sms.listedCalls.push('2026-10-15 17:41:00');
    clock = ist('2026-10-15 18:05');
    expect(await scheduledSmsCheck(app.deps)).toBe('checked');
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', call_sid: call.callSid, created_at: ist('2026-10-15 18:05'), send_by: ist('2026-10-15 18:07') });
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', call_end_via: 'scheduled', call_end_time: '2026-10-15 17:42:40', sent_at: ist('2026-10-15 18:06') });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: 'accepted' });
  });

  it('gives a recovered confirmation no fresh minutes: once 25 minutes have passed since the booking, a check ends it unsent', async () => {
    app.sms.recentCalls = 'listed';
    const clinic = await createClinic(app.t.db, { name: 'Recovered Late Clinic' });
    const from = '+919845200014';
    clock = ist('2026-10-15 17:42');
    const { call } = await bookWithoutConfirmation(clinic, from);
    const { token } = await booking(clinic);
    // Exotel lists the call as over, but its Call Details gives no real EndTime yet.
    app.sms.endCall(call.callSid, null);
    app.sms.listedCalls.push('2026-10-15 17:41:00');
    clock = ist('2026-10-15 18:05');
    expect(await scheduledSmsCheck(app.deps)).toBe('checked'); // recorded at 18:05, to go by 18:07
    expect(await nextMinute()).toBe('checked'); // 18:06
    expect(await nextMinute()).toBe('checked'); // 18:07, the last moment it may go
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', call_status: 'completed', send_by: ist('2026-10-15 18:07') });

    // Exotel now reports the end, but at 18:08 the booking is 26 minutes old. The call-end step's watch (the
    // path that runs during the call) ends the confirmation unsent, as the scheduled check would.
    app.sms.endCall(call.callSid, '2026-10-15 17:42:40');
    clock = ist('2026-10-15 18:08');
    let outcome = '';
    const warned = await quietly(async () => void (outcome = await watchCallEnd(app.deps, (await smsRow(clinic)).id, 'call_end', CALL_END_WATCH_MS)));
    expect(outcome).toBe('expired');
    expect(warned).toMatch(/not sent: Exotel never confirmed that the call had ended within 25 minutes of the booking \(call_end_unverified\)/);
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toEqual([]);
    expect(await smsRow(clinic)).toMatchObject({ status: 'failed', error: 'call_end_unverified', attempts: 0, sent_at: null, call_ended_at: null });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', token, sms_status: 'failed' });
  });

  it('records no SMS for a booking already past its 25 minutes when the check finds its confirmation missing, and keeps the booking and its token', async () => {
    app.sms.recentCalls = 'listed';
    const clinic = await createClinic(app.t.db, { name: 'Recovered Too Late Clinic' });
    const from = '+919845200011';
    clock = ist('2026-10-15 17:39');
    const { call } = await bookWithoutConfirmation(clinic, from);
    const { token } = await booking(clinic);
    app.sms.endCall(call.callSid, '2026-10-15 17:39:40');
    app.sms.listedCalls.push('2026-10-15 17:38:00');

    // At 18:05 the booking is 26 minutes old. Its call began 27 minutes ago, so the check runs, but the send
    // window is over: no SMS is recorded or sent, and the booking's confirmation is marked failed.
    clock = ist('2026-10-15 18:05');
    let result = '';
    const warned = await quietly(async () => void (result = await scheduledSmsCheck(app.deps)));
    expect(result).toBe('checked');
    expect(warned).toMatch(/SMS confirmation for appointment [0-9a-f-]{36} not recorded: the booking is more than 25 minutes old \(send_window_passed\)/);
    expect(warned).not.toContain(from.slice(3));
    expect((await app.t.db.query(`SELECT id FROM sms_messages WHERE business_id = $1`, [clinic.businessId])).rows).toEqual([]);
    expect(await booking(clinic)).toMatchObject({ status: 'booked', token, sms_status: 'failed', confirmation_started_at: ist('2026-10-15 18:05') });

    // Once marked, later checks leave it be, and nothing is ever sent.
    expect(await quietly(() => nextMinute())).toBe('');
    expect(app.sms.to(from)).toEqual([]);
    expect(await booking(clinic)).toMatchObject({ status: 'booked', token, sms_status: 'failed' });
  });

  it('still ends a confirmation 25 minutes after its booking when Exotel never confirms the call over, for a booking made 14 minutes into its call', async () => {
    clock = ist('2026-10-15 18:05');
    app.sms.recentCalls = 'listed';
    const clinic = await createClinic(app.t.db, { name: 'Window Expiry Clinic' });
    const from = '+919845200013';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle(); // the step watches find the call live
    // The call began at 17:51, 14 minutes before the booking. Exotel lists it as over, but its Call Details
    // never gives a real EndTime.
    app.sms.endCall(call.callSid, null);
    app.sms.listedCalls.push('2026-10-15 17:51:00');

    clock = ist('2026-10-15 18:30'); // 25 minutes after the booking: it still waits
    expect(await scheduledSmsCheck(app.deps)).toBe('checked');
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', call_status: 'completed', sent_at: null, send_by: ist('2026-10-15 18:30') });

    // The first check past the 25 minutes: the call began exactly 40 minutes ago, still in the window, so the
    // check runs and ends the confirmation unsent; the booking keeps its token.
    clock = ist('2026-10-15 18:31');
    let result = '';
    expect(await quietly(async () => void (result = await scheduledSmsCheck(app.deps)))).toMatch(/within 25 minutes of the booking \(call_end_unverified\)/);
    expect(result).toBe('checked');
    expect(app.sms.callLists.at(-1)!.get('DateCreated')).toBe('gte:2026-10-15 17:51:00;lte:2026-10-15 18:36:00');
    expect(await smsRow(clinic)).toMatchObject({ status: 'failed', error: 'call_end_unverified', attempts: 0, sent_at: null });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: 'failed' });
    expect(app.sms.to(from)).toEqual([]);
  });
});

describe("reading Exotel's Call Details", () => {
  const answer = (Status: string, EndTime: unknown, Sid = 'CA0000000001') => ({ Call: { Sid, Status, StartTime: '2026-10-15 18:05:00', EndTime } });

  it('counts a call as over only with a final status and a real EndTime', () => {
    expect(readCallDetails('CA0000000001', answer('completed', '2026-10-15 18:07:00'))).toEqual({ state: 'ended', status: 'completed', endTime: '2026-10-15 18:07:00' });
    for (const status of ['failed', 'busy', 'no-answer', 'canceled', 'Completed']) {
      expect(readCallDetails('CA0000000001', answer(status, '2026-10-15 18:07:00')).state, status).toBe('ended');
    }
    const live: [string, unknown][] = [
      ['in-progress', null],
      ['in-progress', '2026-10-15 18:07:00'],
      ['ringing', null],
      ['queued', undefined],
      ['completed', null],
      ['completed', ''],
      ['completed', '0000-00-00 00:00:00'],
      ['completed', '1970-01-01 05:30:00'],
      ['completed', '15/10/2026 18:07'],
    ];
    for (const [status, end] of live) expect(readCallDetails('CA0000000001', answer(status, end)), `${status} ${end}`).toEqual({ state: 'live', status });
    expect(readCallDetails('CA0000000001', answer('completed', '2026-10-15 18:07:00', 'CA0000000002'))).toEqual({ state: 'unknown', reason: 'other_call' });
    expect(readCallDetails('CA0000000001', answer('completed; DROP TABLE', '2026-10-15 18:07:00'))).toEqual({ state: 'unknown', reason: 'unreadable_status' });
    expect(readCallDetails('CA0000000001', { Call: { Sid: 'CA0000000001' } })).toEqual({ state: 'unknown', reason: 'unreadable_answer' });
    expect(readCallDetails('CA0000000001', null)).toEqual({ state: 'unknown', reason: 'unreadable_answer' });
    expect(isExotelTime('2026-10-15 18:07:00')).toBe(true);
    expect(isExotelTime('1999-12-31 23:59:59')).toBe(false);
  });

  it('writes times as Exotel shows them (India time) and only reads, with the account key', async () => {
    expect(exotelTime(ist('2026-10-15 18:05'))).toBe('2026-10-15 18:05:00');
    expect(exotelTime(new Date('2026-10-15T23:59:59Z'))).toBe('2026-10-16 05:29:59');
    const seen: { url: string; method: string; auth: string | null }[] = [];
    const checker = createExotelCallStatusChecker(TEST_NOTIFY_CONFIG.bookingSms!, async (input, init) => {
      seen.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization') });
      return Response.json(answer('in-progress', null, 'CA/1 2'));
    });
    expect(await checker.check('CA/1 2', { endSignalAt: null })).toEqual({ state: 'live', status: 'in-progress' });
    expect(seen).toEqual([{ url: 'https://api.exotel.com/v1/Accounts/kartha_test/Calls/CA%2F1%202.json', method: 'GET', auth: `Basic ${Buffer.from('exotel-key:exotel-token').toString('base64')}` }]);
    const failing = (error: Error) => createExotelCallStatusChecker(TEST_NOTIFY_CONFIG.bookingSms!, async () => Promise.reject(error));
    expect(await failing(Object.assign(new Error('timed out'), { name: 'TimeoutError' })).check('CA0000000001', { endSignalAt: null })).toEqual({ state: 'unknown', reason: 'timeout' });
    expect(await failing(new TypeError('fetch failed')).check('CA0000000001', { endSignalAt: null })).toEqual({ state: 'unknown', reason: 'network_error' });
    expect(await failing(new TypeError('fetch failed')).recentIncomingCalls(new Date(), 60_000)).toBeNull();
  });
});

/** The test database, failing the first `times` queries that `match` picks, as if the connection dropped right there. */
function failingQueries(match: (text: string, values: unknown[] | undefined) => boolean, times = 1, error: Error = new Error('connection lost')): Database {
  let left = times;
  const guard = (q: Queryable): Queryable => ({
    query: ((text: string, values?: unknown[]) => {
      if (left > 0 && match(text, values)) {
        left--;
        return Promise.reject(error);
      }
      return q.query(text, values);
    }) as Queryable['query'],
  });
  const db = app.t.db as Database;
  return { ...guard(db), transaction: (fn) => db.transaction((tx) => fn(guard(tx))), close: () => db.close() };
}

/**
 * A scheduled run on its own clock, which moves only as Exotel takes time (as the test says): `start` ms
 * are gone when the check begins, then each call-list question, Call Details question and send adds its
 * cost. Every request still goes to the scripted fake.
 */
function timedRun(costs: { callList?: number; callDetails?: number; send?: number }, start = 0) {
  let elapsed = start;
  const network: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    elapsed += /\/Calls\.json$/.test(path) ? (costs.callList ?? 0) : /\/Calls\//.test(path) ? (costs.callDetails ?? 0) : (costs.send ?? 0);
    return app.sms.fetch(input, init);
  };
  return {
    deps: { ...app.deps, notify: createNotifier(app.config.notify, network) },
    budget: scheduledRunBudget(0, () => elapsed),
    elapsed: () => elapsed,
    advance: (ms: number) => void (elapsed += ms),
  };
}

/**
 * The test database as a timed run's clock sees it: each query takes `costOf(text, values)` ms of that clock once
 * the database has answered. `queries` records when each began on that clock and how it ended (ok, or the
 * error's name), so a test can see which were refused before they reached the database.
 */
function timedDb(run: { elapsed: () => number; advance: (ms: number) => void }, costOf: (text: string, values: unknown[] | undefined) => number) {
  const queries: { at: number; outcome: string }[] = [];
  const guard = (q: Queryable): Queryable => ({
    query: (async (text: string, values?: unknown[]) => {
      const entry = { at: run.elapsed(), outcome: 'ok' };
      queries.push(entry);
      try {
        const result = await q.query(text, values);
        run.advance(costOf(text, values));
        return result;
      } catch (error) {
        entry.outcome = error instanceof Error ? error.name : 'unknown';
        throw error;
      }
    }) as Queryable['query'],
  });
  const db = app.t.db as Database;
  const timed: Database = { ...guard(db), transaction: (fn) => db.transaction((tx) => fn(guard(tx))), close: () => db.close() };
  return { db: timed, queries };
}

/** Exotel's delivery report for one message, posted form-encoded to that message's own signed URL. */
const deliveryReport = (id: string, fields: Record<string, string>) =>
  app.handler(
    new Request(`${ORIGIN}/api/sms/status/${id}/${smsCallbackSignature(app.config.hashSecret, id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    }),
  );

const appointmentId = async (clinic: TestClinic) => one(await app.t.db.query<{ id: string }>(`SELECT id FROM appointments WHERE business_id = $1`, [clinic.businessId])).id;

describe("the scheduled check's time: Netlify stops it 30 seconds after it starts", () => {
  it('counts from the first line of the function and keeps 6 seconds spare, so a step starts only if its worst case ends within 24 seconds', () => {
    expect(scheduledRunBudget(1_000).endsAt).toBe(25_000);
    // Each step's worst case: Exotel's own timeouts (4 s for the call list and Call Details, 10 s to send), and 2 s of database work.
    expect(STEP_MS).toEqual({ callList: 4_000, upkeep: 4_000, record: 2_000, callCheck: 6_000, send: 12_000 });
    let now = 12_000;
    const budget = scheduledRunBudget(0, () => now);
    expect(fitsIn(budget, STEP_MS.send)).toBe(true); // it would end at 24 s exactly
    now = 12_001;
    expect(fitsIn(budget, STEP_MS.send)).toBe(false);
    expect(fitsIn(budget, STEP_MS.callCheck)).toBe(true);
  });

  it('asks Exotel nothing and opens no database connection when the run begins with too little time left', async () => {
    clock = ist('2026-10-15 18:05');
    const lists = app.sms.callLists.length;
    const late = timedRun({}, 20_001); // a 4-second call-list question would end past 24 s
    let result = '';
    expect(await quietly(async () => void (result = await scheduledSmsCheck({ ...late.deps, db: untouchable().db }, late.budget)))).toMatch(/too little time left to ask Exotel anything/);
    expect(result).toBe('out_of_time');
    expect(app.sms.callLists).toHaveLength(lists);
  });

  it("starts no send it couldn't finish in time and leaves the message waiting; the next minute sends it, once", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Slow Exotel Clinic' });
    const from = '+919845200015';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle(); // the watches find the call live
    app.sms.endCall(call.callSid);
    clock = ist('2026-10-15 18:06');
    // A slow run: 8 seconds gone before it began, and Exotel takes 3.9 seconds to answer each question. The
    // call list ends at 11.9 s; the Call Details check fits (11.9 + 6 <= 24) and ends at 15.8 s; a send
    // (12 s) would end past 24 s, so none is started.
    const slow = timedRun({ callList: 3_900, callDetails: 3_900 }, 8_000);
    let result = '';
    const warned = await quietly(async () => void (result = await scheduledSmsCheck(slow.deps, slow.budget)));
    expect(result).toBe('checked');
    expect(warned).toContain(`the call for appointment ${await appointmentId(clinic)} has ended, but this run has too little time left to send its SMS confirmation; a later check sends it`);
    expect(slow.elapsed() + STEP_MS.send).toBeGreaterThan(24_000);
    expect(app.sms.to(from)).toEqual([]);
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', attempts: 0, call_ended_at: null });
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', attempts: 1, call_end_via: 'scheduled' });
  });

  it("starts no send from a watch once too little of its function call's 60 seconds is left; the scheduled check sends it", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Late Watch Clinic' });
    const from = '+919845200019';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    app.sms.endCall(call.callSid);
    const { id } = await smsRow(clinic);
    // The watch's own clock: it began at 0, asks at 42 s, and Exotel's answer comes at 44.5 s. A send could
    // then run to 56.5 s, too close to Netlify's 60.
    const ticks = [0, 42_000, 44_500];
    let outcome = '';
    const warned = await quietly(async () => void (outcome = await watchCallEnd(app.deps, id, 'call_end', [42_000], () => ticks.shift() ?? 44_500)));
    expect(outcome).toBe('waiting');
    expect(warned).toMatch(/too little time left to send its SMS confirmation; a later check sends it/);
    expect(app.sms.to(from)).toEqual([]);
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('checks the time again just before asking Exotel, and sends nothing when the claim took too long: the message goes back unsent, due at once', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Slow Claim Clinic' });
    const from = '+919845200035';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    app.sms.endCall(call.callSid);
    const { id } = await smsRow(clinic);
    clock = ist('2026-10-15 18:06');
    // The run's clock: the call list and Call Details take a second each, so a send still fits when the
    // message is claimed (2 + 12 <= 24 s); the claim itself then takes 11 seconds (a slow database).
    const run = timedRun({ callList: 1_000, callDetails: 1_000 });
    let claimedAt = -1;
    const timed = timedDb(run, (text, values) => {
      if (!/SET status = 'sending', attempts = 1,/.test(text) || values?.[1] !== id) return 0;
      claimedAt = run.elapsed();
      return 11_000;
    });
    let result = '';
    const warned = await quietly(async () => void (result = await scheduledSmsCheck({ ...run.deps, db: timed.db }, run.budget)));
    expect(result).toBe('checked');
    // A send fitted when the message was claimed, and no longer once the claim was done.
    expect(claimedAt).toBeGreaterThan(0);
    expect(claimedAt + STEP_MS.send).toBeLessThanOrEqual(24_000);
    expect(run.elapsed()).toBe(claimedAt + 11_000);
    expect(run.elapsed() + STEP_MS.send).toBeGreaterThan(24_000);
    expect(warned).toContain(`SMS ${id}: too little of this function call's time was left to wait for Exotel's answer, so it wasn't sent; a later check sends it (out_of_time)`);
    // No request at all: Exotel was never asked, so the message is not unconfirmed but due again at once.
    expect(app.sms.requestsTo(from)).toEqual([]);
    expect(await smsRow(clinic)).toMatchObject({ status: 'retry', attempts: 1, error: 'out_of_time', next_attempt_at: ist('2026-10-15 18:06'), call_end_via: 'scheduled' });
    expect(await booking(clinic)).toMatchObject({ sms_status: null });
    // The next minute sends it, once; the claim that was given back doesn't count as an attempt.
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', attempts: 1, error: null });
    expect(await booking(clinic)).toMatchObject({ sms_status: 'accepted' });
  });

  it('gives the message back unsent when a watch runs out of time while claiming it', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Slow Watch Claim Clinic' });
    const from = '+919845200037';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    app.sms.endCall(call.callSid);
    const { id } = await smsRow(clinic);
    // The watch's own clock: it began at 0 and asks at 42 s. A send still fits when the message is claimed
    // (43 s), but once the claim is done it is 44.5 s: too late to wait for Exotel's answer.
    const ticks = [0, 42_000, 43_000, 44_500];
    let outcome = '';
    const warned = await quietly(async () => void (outcome = await watchCallEnd(app.deps, id, 'call_end', [42_000], () => ticks.shift() ?? 44_500)));
    expect(outcome).toBe('released');
    expect(warned).toContain(`SMS ${id}: too little of this function call's time was left to wait for Exotel's answer, so it wasn't sent; a later check sends it (out_of_time)`);
    expect(app.sms.requestsTo(from)).toEqual([]);
    expect(await smsRow(clinic)).toMatchObject({ status: 'retry', attempts: 1, error: 'out_of_time' });
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'accepted', attempts: 1 });
  });

  it("stops the run's database queries before Netlify's limit, so a slow database can't hold the run past 30 seconds; the next run carries on", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Slow Database Clinic' });
    const from = '+919845200036';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    app.sms.endCall(call.callSid);
    clock = ist('2026-10-15 18:06');
    // The run's clock: the call list takes a second, then the upkeep's first statement takes 28 (a database
    // waking up slowly, say). No query of the run may still run within a second of Netlify's 30.
    const run = timedRun({ callList: 1_000 });
    expect(run.budget.stopsAt).toBe(29_000);
    let slow = true;
    const timed = timedDb(run, () => {
      if (!slow) return 0;
      slow = false;
      return 28_000;
    });
    let result = '';
    const logged = await quietly(async () => void (result = await scheduledSmsCheck({ ...run.deps, db: timed.db }, run.budget)));
    expect(result).toBe('checked');
    expect(run.elapsed()).toBe(29_000);
    expect(logged).toContain(`the scheduled check couldn't run its upkeep (${new DatabaseDeadlineError().name}: no time left for a database query before the deadline)`);
    // Every query that began too close to the deadline was refused before it reached the database, and the
    // run started nothing more.
    const late = timed.queries.filter((q) => q.at > run.budget.stopsAt - MIN_QUERY_MS);
    expect(late.length).toBeGreaterThan(0);
    expect(late.every((q) => q.outcome === 'DatabaseDeadlineError')).toBe(true);
    expect(app.sms.requestsTo(from)).toEqual([]);
    expect((await smsRow(clinic)).status).toBe('waiting');
    // The next run sends it, once.
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('marks a send cut off half-way unconfirmed after 3 minutes, never sends it again, and still takes its late delivery report', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Cut Off Clinic' });
    const from = '+919845200016';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    app.sms.endCall(call.callSid);
    const { id } = await smsRow(clinic);
    // The function call is cut off right after Exotel was asked: neither Exotel's answer nor "unconfirmed"
    // can be recorded, so the message is left `sending`.
    const gone = { ...app.deps, db: failingQueries((text) => /SET provider_ref = \$3|SET status = 'unconfirmed', error = \$3/.test(text), 2) };
    const logged = await quietly(() => watchCallEnd(gone, id, 'call_end', [3_000]));
    expect(logged).toContain(`SMS ${id}: the send stopped with an error (Error: connection lost) after Exotel was asked: it may have gone, so it is not sent again`);
    expect(logged).toContain(`SMS ${id}: what became of it couldn't be recorded either (Error: connection lost)`);
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'sending', attempts: 1 });

    // Up to 3 minutes after its claim (18:05) the upkeep leaves it: the run that claimed it might still be going.
    expect(SMS_SENDING_STALE_MS).toBe(3 * 60_000);
    clock = ist('2026-10-15 18:08');
    expect(await scheduledSmsCheck(app.deps)).toBe('checked');
    expect((await smsRow(clinic)).status).toBe('sending');
    // After that it is unconfirmed: never failed, never sent again, and the booking's outcome stays unknown.
    clock = new Date(ist('2026-10-15 18:08').getTime() + 1_000);
    expect(await quietly(() => scheduledSmsCheck(app.deps))).toContain(`SMS ${id} was cut off while it was being sent (send_interrupted)`);
    expect(await smsRow(clinic)).toMatchObject({ status: 'unconfirmed', error: 'send_interrupted', attempts: 1, sent_at: null });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: null });
    await nextMinute();
    await nextMinute();
    expect(app.sms.to(from)).toHaveLength(1);

    // Exotel's delivery report, on the message's own signed URL, still settles it and binds its SmsSid.
    expect((await deliveryReport(id, { SmsSid: 'sms_cut_off_0001', Status: 'sent', DetailedStatus: 'DELIVERED_TO_HANDSET', DetailedStatusCode: '20005' })).status).toBe(200);
    expect(await smsRow(clinic)).toMatchObject({ status: 'delivered', error: null, provider_ref: 'sms_cut_off_0001' });
    expect(await booking(clinic)).toMatchObject({ sms_status: 'accepted' });
    expect((await deliveryReport(id, { SmsSid: 'sms_someone_else', DetailedStatusCode: '23082' })).status).toBe(404);
  });

  it('puts back a send that stopped before Exotel was asked, for its retry, and marks one that stopped after unconfirmed', async () => {
    clock = ist('2026-10-15 18:05');
    const before = await createClinic(app.t.db, { name: 'Stopped Before Clinic' });
    const after = await createClinic(app.t.db, { name: 'Stopped After Clinic' });
    const first = (await phoneCall(app, before, ['1', '1', ''], '+919845200017', { keepLive: true })).call;
    const second = (await phoneCall(app, after, ['1', '1', ''], '+919845200018', { keepLive: true })).call;
    await app.settle();
    app.sms.endCall(first.callSid).endCall(second.callSid);

    // Before: the booking can't be read for the text, so nothing is sent, and the message waits 30 s for its retry.
    const beforeId = (await smsRow(before)).id;
    const unread = { ...app.deps, db: failingQueries((text) => /FROM appointments a JOIN businesses b/.test(text)) };
    expect(await quietly(() => watchCallEnd(unread, beforeId, 'call_end', [3_000]))).toContain(
      `SMS ${beforeId}: the send stopped with an error (Error: connection lost) before Exotel was asked: nothing was sent`,
    );
    expect(app.sms.to('+919845200017')).toEqual([]);
    expect(await smsRow(before)).toMatchObject({ status: 'retry', attempts: 1, error: 'send_error' });
    expect(await booking(before)).toMatchObject({ sms_status: null });

    // After: Exotel took it, but its answer couldn't be recorded: unconfirmed, never sent again.
    const afterId = (await smsRow(after)).id;
    const unrecorded = { ...app.deps, db: failingQueries((text) => /SET provider_ref = \$3/.test(text)) };
    expect(await quietly(() => watchCallEnd(unrecorded, afterId, 'call_end', [3_000]))).toContain(
      `SMS ${afterId}: the send stopped with an error (Error: connection lost) after Exotel was asked: it may have gone, so it is not sent again`,
    );
    expect(await smsRow(after)).toMatchObject({ status: 'unconfirmed', attempts: 1, error: 'send_error' });
    expect(await booking(after)).toMatchObject({ sms_status: null });

    // The scheduled check sends the first at its retry, once, and never sends the second again.
    clock = ist('2026-10-15 18:06');
    expect(await scheduledSmsCheck(app.deps)).toBe('checked');
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to('+919845200017')).toHaveLength(1);
    expect(await smsRow(before)).toMatchObject({ status: 'accepted', attempts: 2 });
    expect(await booking(before)).toMatchObject({ sms_status: 'accepted' });
    expect(app.sms.to('+919845200018')).toHaveLength(1);
    expect((await smsRow(after)).status).toBe('unconfirmed');
  });

  it('logs an error without the values it may carry: a database error by its code and names only, any other with numbers masked', () => {
    const dbError = Object.assign(new Error('new row for relation "appointments" violates check constraint, value "+919845012345"'), {
      severity: 'ERROR',
      code: '23514',
      table: 'appointments',
      constraint: 'appointments_phone_check',
      detail: 'Failing row contains (+919845012345)',
    });
    expect(loggableError(dbError)).toBe('database error 23514 (appointments, appointments_phone_check)');
    expect(loggableError(new TypeError('cannot send to +91 98450 12345 now'))).toBe('TypeError: cannot send to [number] now');
    expect(loggableError(new Error('fetch failed for 9845012345'))).toBe('Error: fetch failed for [number]');
    expect(loggableError(new Error('x'.repeat(500))).length).toBe(160);
    expect(loggableError('a thrown string')).toBe('not an Error');
  });
});

describe('ending what is past its send_by, from the database alone', () => {
  it('ends it at a quarter-hour after Exotel lists no call from the last 40 minutes, asking Call Details nothing once its send_by has passed, and otherwise sleeps', async () => {
    clock = ist('2026-10-15 18:05');
    app.sms.recentCalls = 'listed';
    const clinic = await createClinic(app.t.db, { name: 'Quiet Upkeep Clinic' });
    const from = '+919845200020';
    await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    // The call began at 17:45, 20 minutes before the booking: its confirmation waits until 18:30, and the
    // call leaves the 40-minute window at 18:25.
    app.sms.listedCalls.push('2026-10-15 17:45:00');
    clock = ist('2026-10-15 18:25');
    expect(await scheduledSmsCheck(app.deps)).toBe('checked');
    const lookups = app.sms.callLookups.length;
    // Between quarter-hours no database connection at all.
    for (const at of ['2026-10-15 18:26', '2026-10-15 18:31', '2026-10-15 18:44']) {
      clock = ist(at);
      expect(await scheduledSmsCheck(untouchable()), at).toBe('no_recent_calls');
    }
    // At 18:30 the quarter-hour check runs in full (Exotel lists the call in the last 100 minutes). The
    // send_by isn't past yet, so Call Details is asked once more: the call is still live, and nothing is sent.
    clock = ist('2026-10-15 18:30');
    expect(await scheduledSmsCheck(app.deps)).toBe('upkeep');
    expect((await smsRow(clinic)).status).toBe('waiting');
    expect(app.sms.callLookups).toHaveLength(lookups + 1);
    // At 18:45 it ends the confirmation unsent: no Call Details question, no SMS.
    clock = ist('2026-10-15 18:45');
    let result = '';
    const warned = await quietly(async () => void (result = await scheduledSmsCheck(app.deps)));
    expect(result).toBe('upkeep');
    expect(warned).toMatch(/SMS [0-9a-f-]{36} not sent: Exotel never confirmed that the call had ended within 25 minutes of the booking \(call_end_unverified\)/);
    expect(app.sms.callLookups).toHaveLength(lookups + 1);
    expect(await smsRow(clinic)).toMatchObject({ status: 'failed', error: 'call_end_unverified', attempts: 0, sent_at: null, next_check_at: null });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: 'failed' });
    // What it asked Exotel: the last 40 minutes, then the last 100.
    expect(SCHEDULED_UPKEEP_CALL_WINDOW_MS).toBe(100 * 60_000);
    expect(app.sms.callLists.slice(-2).map((query) => query.get('DateCreated'))).toEqual(['gte:2026-10-15 18:05:00;lte:2026-10-15 18:50:00', 'gte:2026-10-15 17:05:00;lte:2026-10-15 18:50:00']);
    // With no call in the last 100 minutes, even a quarter-hour opens no database connection.
    clock = ist('2026-10-15 19:30');
    expect(await scheduledSmsCheck(untouchable())).toBe('no_recent_calls');
    expect(app.sms.to(from)).toEqual([]);
  });

  it("ends it at a quarter-hour while Exotel can't say whether calls came in, asking Call Details nothing", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Exotel Down Clinic' });
    const from = '+919845200021';
    await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    const lookups = app.sms.callLookups.length;
    app.sms.recentCalls = 'error';
    // Between quarter-hours: no database connection; it waits for Exotel.
    clock = ist('2026-10-15 18:31');
    let result = '';
    expect(await quietly(async () => void (result = await scheduledSmsCheck(untouchable())))).toMatch(/couldn't ask Exotel for recent calls/);
    expect(result).toBe('exotel_unavailable');
    // At the quarter-hour the full check runs anyway: its upkeep ends the confirmation, past its send_by
    // (18:30), unsent, before any Call Details question.
    clock = ist('2026-10-15 18:45');
    const warned = await quietly(async () => void (result = await scheduledSmsCheck(app.deps)));
    expect(result).toBe('exotel_unavailable');
    expect(warned).toMatch(/not sent: Exotel never confirmed that the call had ended within 25 minutes of the booking \(call_end_unverified\)/);
    expect(app.sms.callLookups).toHaveLength(lookups);
    expect(await smsRow(clinic)).toMatchObject({ status: 'failed', error: 'call_end_unverified' });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: 'failed' });
    expect(app.sms.to(from)).toEqual([]);
  });

  it('ends it before asking Call Details anything, so a failing Call Details never holds it', async () => {
    clock = ist('2026-10-15 18:05');
    const waiting = await createClinic(app.t.db, { name: 'Call Details Down Clinic' });
    const { call } = await phoneCall(app, waiting, ['1', '1', ''], '+919845200022', { keepLive: true });
    await app.settle();
    // Call Details answers nothing for this call, whenever it is asked.
    const asked: string[] = [];
    const network: typeof fetch = async (input, init) => {
      const sid = /\/Calls\/([^/]+)\.json$/.exec(new URL(String(input)).pathname)?.[1];
      if (sid) {
        asked.push(decodeURIComponent(sid));
        return new Response('{}', { status: 500 });
      }
      return app.sms.fetch(input, init);
    };
    const deps = { ...app.deps, notify: createNotifier(app.config.notify, network) };
    clock = ist('2026-10-15 18:29');
    expect(await quietly(() => scheduledSmsCheck(deps))).toMatch(/Exotel's Call Details gave no answer \(http_500\)/);
    expect(asked).toContain(call.callSid);
    asked.length = 0;
    // Past its send_by (18:30), the upkeep ends it unsent before any question about it.
    clock = ist('2026-10-15 18:31');
    expect(await quietly(() => scheduledSmsCheck(deps))).toContain(`SMS ${(await smsRow(waiting)).id} not sent: Exotel never confirmed that the call had ended within 25 minutes of the booking (call_end_unverified)`);
    expect(asked).not.toContain(call.callSid);
    expect(await smsRow(waiting)).toMatchObject({ status: 'failed', error: 'call_end_unverified', attempts: 0 });
    expect(await booking(waiting)).toMatchObject({ sms_status: 'failed' });
    expect(app.sms.to('+919845200022')).toEqual([]);
  });

  it('ends a retry that no run reached before its send_by, before the retry step could send it', async () => {
    clock = ist('2026-10-15 18:05');
    const retrying = await createClinic(app.t.db, { name: 'Retry Past Window Clinic' });
    const from = '+919845200023';
    // The first attempt never reaches Exotel (no connection): the next is due at 18:05:30.
    app.sms.failNext(connectionError('ECONNREFUSED'));
    await phoneCall(app, retrying, ['1', '1', ''], from);
    await quietly(() => app.settle());
    expect(await smsRow(retrying)).toMatchObject({ status: 'retry', attempts: 1, next_attempt_at: new Date(ist('2026-10-15 18:05').getTime() + 30_000), send_by: ist('2026-10-15 18:30') });
    // No run reaches it before 18:31 (Netlify ran none meanwhile, and no delivery report came in to sweep it).
    // At 18:31 the full check's upkeep ends it first, so its retry step never sends it.
    clock = ist('2026-10-15 18:31');
    let result = '';
    const warned = await quietly(async () => void (result = await scheduledSmsCheck(app.deps)));
    expect(result).toBe('checked');
    expect(warned).toContain(`SMS ${(await smsRow(retrying)).id} not sent again (retry_window_passed)`);
    expect(await smsRow(retrying)).toMatchObject({ status: 'failed', error: 'retry_window_passed', attempts: 1, next_attempt_at: null });
    expect(await booking(retrying)).toMatchObject({ status: 'booked', sms_status: 'failed' });
    await nextMinute();
    expect(app.sms.requestsTo(from)).toHaveLength(1);
  });

  it('lets nothing run while booking SMS is off, and once it is on again never sends what is past its send_by', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Switched Off Clinic' });
    const from = '+919845200024';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    const { id } = await smsRow(clinic);
    // Booking SMS switched off (BOOKING_SMS_ENABLED removed, then a deploy): the scheduled check touches
    // nothing at any minute, a quarter-hour included, and the message keeps saying `waiting`.
    const off = { ...untouchable(), notify: { ...app.deps.notify, bookingSms: null, callStatus: null } };
    for (const at of ['2026-10-15 18:20', '2026-10-15 18:45', '2026-10-15 19:00']) {
      clock = ist(at);
      expect(await scheduledSmsCheck(off), at).toBe('off');
    }
    app.sms.endCall(call.callSid); // meanwhile the call ended
    expect(await smsRow(clinic)).toMatchObject({ status: 'waiting', send_by: ist('2026-10-15 18:30') });

    // Switched on again at 19:01. The database itself refuses to claim it for sending past its send_by...
    clock = ist('2026-10-15 19:01');
    const record = (await stillWaiting(app.deps, id))!;
    expect(await claimAfterCall(app.deps, record, { via: 'scheduled', status: 'completed', endTime: '2026-10-15 18:07:00' })).toBeNull();
    expect((await smsRow(clinic)).status).toBe('waiting');
    // ...and the first check ends it unsent, before any Call Details question about it.
    const lookups = app.sms.callLookups.filter((sid) => sid === call.callSid).length;
    expect(await quietly(() => scheduledSmsCheck(app.deps))).toContain(`SMS ${id} not sent: Exotel never confirmed`);
    expect(app.sms.callLookups.filter((sid) => sid === call.callSid)).toHaveLength(lookups);
    expect(await watchCallEnd(app.deps, id, 'call_end', CALL_END_WATCH_MS)).toBe('done');
    await nextMinute();
    expect(app.sms.to(from)).toEqual([]);
    expect(await smsRow(clinic)).toMatchObject({ status: 'failed', error: 'call_end_unverified', attempts: 0, sent_at: null });
    expect(await booking(clinic)).toMatchObject({ status: 'booked', sms_status: 'failed' });
  });
});

describe("the scheduled check while Exotel's call list fails, and its pace", () => {
  it('checks each waiting confirmation by Call Details at the quarter-hour, sending only the ones whose call it reports over, and opens no database connection in between', async () => {
    clock = ist('2026-10-15 18:05');
    const ended = await createClinic(app.t.db, { name: 'List Down Ended Clinic' });
    const live = await createClinic(app.t.db, { name: 'List Down Live Clinic' });
    const endedFrom = '+919845200031';
    const liveFrom = '+919845200032';
    const { call } = await phoneCall(app, ended, ['1', '1', ''], endedFrom, { keepLive: true });
    const liveCall = (await phoneCall(app, live, ['1', '1', ''], liveFrom, { keepLive: true })).call;
    await app.settle(); // both calls are live: both confirmations wait
    app.sms.endCall(call.callSid);
    app.sms.recentCalls = 'error';
    // Between quarter-hours: no database connection and nothing sent, however long the list fails.
    for (const at of ['2026-10-15 18:06', '2026-10-15 18:10', '2026-10-15 18:14']) {
      clock = ist(at);
      let result = '';
      expect(await quietly(async () => void (result = await scheduledSmsCheck(untouchable()))), at).toMatch(/couldn't ask Exotel for recent calls/);
      expect(result, at).toBe('exotel_unavailable');
    }
    expect(app.sms.to(endedFrom)).toEqual([]);
    // At 18:15 the full check runs from the database: Call Details reports the first call over, so its SMS
    // goes; the second call is still live, so its confirmation keeps waiting.
    clock = ist('2026-10-15 18:15');
    const lookups = app.sms.callLookups.length;
    let result = '';
    await quietly(async () => void (result = await scheduledSmsCheck(app.deps)));
    expect(result).toBe('exotel_unavailable');
    expect(app.sms.callLookups.slice(lookups)).toEqual(expect.arrayContaining([call.callSid, liveCall.callSid]));
    expect(app.sms.to(endedFrom)).toHaveLength(1);
    expect(await smsRow(ended)).toMatchObject({ status: 'accepted', attempts: 1, call_end_via: 'scheduled' });
    expect(await booking(ended)).toMatchObject({ sms_status: 'accepted' });
    expect(app.sms.to(liveFrom)).toEqual([]);
    expect(await smsRow(live)).toMatchObject({ status: 'waiting', attempts: 0 });
    expect(await booking(live)).toMatchObject({ sms_status: null });
  });

  it('tries at most one due retry per scheduled run, so two due retries take two runs', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await createClinic(app.t.db, { name: 'Paced Retry Clinic A' });
    const b = await createClinic(app.t.db, { name: 'Paced Retry Clinic B' });
    app.sms.failNext(connectionError('ECONNREFUSED')).failNext(connectionError('ECONNREFUSED'));
    await phoneCall(app, a, ['1', '1', ''], '+919845200033');
    await phoneCall(app, b, ['1', '1', ''], '+919845200034');
    await quietly(() => app.settle());
    expect(await smsRow(a)).toMatchObject({ status: 'retry', attempts: 1 });
    expect(await smsRow(b)).toMatchObject({ status: 'retry', attempts: 1 });
    // 18:06: both are due; the run sends one of them.
    expect(await nextMinute()).toBe('checked');
    expect([(await smsRow(a)).status, (await smsRow(b)).status].sort()).toEqual(['accepted', 'retry']);
    // 18:07: the next run sends the other.
    expect(await nextMinute()).toBe('checked');
    expect(await smsRow(a)).toMatchObject({ status: 'accepted', attempts: 2 });
    expect(await smsRow(b)).toMatchObject({ status: 'accepted', attempts: 2 });
    for (const phone of ['+919845200033', '+919845200034']) {
      expect(app.sms.to(phone), phone).toHaveLength(1);
      expect(app.sms.requestsTo(phone), phone).toHaveLength(2);
    }
  });
});

describe('booking SMS off, on a database still at migration 0005 (as production is until docs/INTEGRATIONS.md step 8)', () => {
  it('books, reads back and ends the call without sms_messages, and the scheduled check touches nothing at any minute', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0005-'));
    for (const file of ['0001_initial.sql', '0002_account_recovery.sql', '0003_token_booking.sql', '0004_clinic_dashboard.sql', '0005_voice_audio.sql']) {
      await copyFile(new URL(`../db/migrations/${file}`, import.meta.url), join(dir, file));
    }
    const old = await startTestDatabase({ migrations: dir });
    try {
      expect(one(await old.db.query<{ found: boolean }>(`SELECT to_regclass('sms_messages') IS NOT NULL AS found`)).found).toBe(false);
      // BOOKING_SMS_ENABLED unset: booking SMS is off, whatever else is set.
      const notify = { ...app.config.notify, bookingSms: null, bookingSmsEnabled: false };
      const deferred: (() => Promise<void>)[] = [];
      const deps = {
        ...app.deps,
        db: old.db,
        config: { ...app.config, notify },
        notify: createNotifier(notify, notifyNetwork(app.email, app.sms)),
        defer: (task: () => Promise<void>) => void deferred.push(task),
      };
      expect(deps.notify.bookingSms).toBeNull();
      expect(deps.notify.callStatus).toBeNull();
      clock = ist('2026-10-15 18:05');
      // No booking_sms_enabled column before 0010: the clinic gets the database's own columns only.
      const clinic = await createClinic(old.db, { name: 'Pre-migration Clinic', settings: { booking_sms_enabled: undefined } });
      const from = '+919845200025';
      const { heard } = await phoneCall({ ...app, handler: createApp(deps) }, clinic, ['1', '1', ''], from);
      expect(heard[2]).toMatch(/^Your token with Doctor .+? is booked\. Token number \d+/);
      expect(heard[2]).not.toContain('SMS');
      for (const task of deferred.splice(0)) await task(); // whatever the call left for later runs without sms_messages
      expect((await old.db.query(`SELECT status, sms_status FROM appointments WHERE business_id = $1`, [clinic.businessId])).rows).toEqual([{ status: 'booked', sms_status: 'skipped' }]);
      // The scheduled check: no database connection and no Exotel question, between quarter-hours and at them.
      const lists = app.sms.callLists.length;
      for (const at of ['2026-10-15 18:06', '2026-10-15 18:15', '2026-10-15 19:00']) {
        clock = ist(at);
        expect(await scheduledSmsCheck({ ...deps, db: untouchable().db }), at).toBe('off');
      }
      expect(app.sms.callLists).toHaveLength(lists);
      expect(app.sms.to(from)).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('one booking or message failing never stops the scheduled check', () => {
  it('records the other missed confirmations when one fails, and logs its id only', async () => {
    clock = ist('2026-10-15 18:05');
    const poisoned = await createClinic(app.t.db, { name: 'Poisoned Missed Clinic' });
    const healthy = await createClinic(app.t.db, { name: 'Healthy Missed Clinic' });
    await bookWithoutConfirmation(poisoned, '+919845200026');
    await bookWithoutConfirmation(healthy, '+919845200027');
    const poisonedId = await appointmentId(poisoned);
    // A database error whose message and detail quote the caller's number.
    const error = Object.assign(new Error('value "+919845200026" violates check constraint'), { severity: 'ERROR', code: '23514', table: 'appointments', detail: 'Failing row contains (+919845200026)' });
    const db = failingQueries((text, values) => /UPDATE appointments a SET confirmation_started_at/.test(text) && values?.[1] === poisonedId, 1, error);
    let result = '';
    const logged = await quietly(async () => void (result = await scheduledSmsCheck({ ...app.deps, db })));
    expect(result).toBe('checked');
    expect(logged).toContain(`the scheduled check couldn't record the confirmation for appointment ${poisonedId} (database error 23514 (appointments)); it carries on with the rest`);
    expect(logged).not.toContain('9845200026');
    expect(await smsRow(healthy)).toMatchObject({ status: 'waiting' });
    // The next minute records the other too, and both are sent once their calls are over.
    expect(await nextMinute()).toBe('checked');
    expect(await smsRow(poisoned)).toMatchObject({ status: 'waiting' });
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to('+919845200026')).toHaveLength(1);
    expect(app.sms.to('+919845200027')).toHaveLength(1);
  });

  it('checks and sends the other confirmations when one fails mid-check, and takes that one up again the next minute', async () => {
    clock = ist('2026-10-15 18:05');
    const poisoned = await createClinic(app.t.db, { name: 'Poisoned Check Clinic' });
    const healthy = await createClinic(app.t.db, { name: 'Healthy Check Clinic' });
    const first = (await phoneCall(app, poisoned, ['1', '1', ''], '+919845200028', { keepLive: true })).call;
    const second = (await phoneCall(app, healthy, ['1', '1', ''], '+919845200029', { keepLive: true })).call;
    await app.settle();
    app.sms.endCall(first.callSid).endCall(second.callSid);
    const poisonedRow = await smsRow(poisoned);
    const db = failingQueries((text, values) => /SET status = 'sending', attempts = 1/.test(text) && values?.[1] === poisonedRow.id);
    clock = ist('2026-10-15 18:06');
    let result = '';
    const logged = await quietly(async () => void (result = await scheduledSmsCheck({ ...app.deps, db })));
    expect(result).toBe('checked');
    expect(logged).toContain(`the scheduled check couldn't finish SMS ${poisonedRow.id} (Error: connection lost); it carries on with the rest`);
    expect(app.sms.to('+919845200029')).toHaveLength(1);
    expect(app.sms.to('+919845200028')).toEqual([]);
    expect(await smsRow(poisoned)).toMatchObject({ status: 'waiting', attempts: 0 }); // its claim never happened
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to('+919845200028')).toHaveLength(1);
    expect(app.sms.to('+919845200029')).toHaveLength(1);
  });
});
