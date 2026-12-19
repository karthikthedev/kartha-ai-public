/**
 * Booking SMS for each clinic separately (db/migrations/0010_booking_sms_per_clinic.sql, the owner's
 * request of 4 Dec 2026): a confirmation is recorded, promised and sent only for a clinic that a Kartha
 * admin has switched it on for, and only while Kartha's own switch (BOOKING_SMS_ENABLED) is on too.
 * Everything runs on a throwaway in-memory database, and every Exotel answer comes from the scripted fake
 * (tests/helpers/fake-notify.ts): nothing reaches a real provider or a real phone.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CLINIC_SMS_SWITCH_NOT_MIGRATED } from '../src/server/admin.ts';
import { DESIGN_FLOWS, exotelQuery, runCall, type CallEvent } from '../src/server/booking/call-flow.ts';
import { queueBookingConfirmation, reconcileBookingSms, retryDueSms, scheduledSmsCheck } from '../src/server/booking/confirm.ts';
import { missingSmsMigration, SMS_CLINIC_SWITCH_MISSING, SMS_RETRY_DELAYS_MS } from '../src/server/booking/sms-log.ts';
import type { NotifyConfig } from '../src/server/config.ts';
import type { AppDeps } from '../src/server/context.ts';
import { createNotifier } from '../src/server/notify/index.ts';
import { smsReasonText, smsSummary } from '../src/components/app/clinic/sms.ts';
import { createTestApp, EXOTEL_SECRET, ORIGIN, type Browser, type TestApp } from './helpers/app.ts';
import { createClinic, ist, phoneCall, signInAsAdmin, signInAsOwnerOf, wordsHeard, type TestClinic } from './helpers/booking.ts';
import { connectionError, notifyNetwork } from './helpers/fake-notify.ts';

let app: TestApp;
let admin: Browser;
let clock = ist('2026-10-15 18:05');
beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
  admin = await signInAsAdmin(app, 'sms-switch-admin@kartha.example');
});
afterEach(async () => {
  await app.settle();
  app.sleeps.length = 0;
  app.duringSleep.run = undefined;
});
afterAll(async () => {
  await app?.stop();
});

/** What the read-back says when, and only when, a confirmation SMS will follow. */
const PROMISE = 'We will send these details to your phone by SMS.';

type SmsRow = { id: string; status: string; error: string | null; attempts: number; appointment_id: string };
const smsRows = async (clinic: TestClinic) =>
  (await app.t.db.query<SmsRow>(`SELECT id, status, error, attempts, appointment_id FROM sms_messages WHERE business_id = $1 ORDER BY created_at`, [clinic.businessId])).rows;
const bookings = async (clinic: TestClinic) =>
  (await app.t.db.query<{ id: string; status: string; sms_status: string | null }>(`SELECT id, status, sms_status FROM appointments WHERE business_id = $1 ORDER BY created_at`, [clinic.businessId])).rows;

/** The admin dashboard's switch for one clinic. */
const switchSms = (clinic: TestClinic, enabled: unknown) => admin.call('PUT', `/api/admin/clinics/${clinic.businessId}/booking-sms`, { enabled });

/** Requests one Exotel step directly, as Exotel would (for example when it repeats one). */
const step = (call: { callSid: string; from: string; to: string }, name: string) => app.handler(new Request(`${ORIGIN}/api/exotel/${EXOTEL_SECRET}/${name}?${exotelQuery(call, null)}`));

/** The app with Kartha's own switch off (BOOKING_SMS_ENABLED unset): its request handler and its dependencies. */
function karthaSwitchOff() {
  const notify: NotifyConfig = { ...app.config.notify, bookingSms: null, bookingSmsEnabled: false };
  const deps: AppDeps = { ...app.deps, config: { ...app.config, notify }, notify: createNotifier(notify, notifyNetwork(app.email, app.sms)) };
  return { handler: app.withConfig({ notify }), deps };
}

/** A minute on, then the scheduled check, as netlify/functions/sms-reconcile.mts runs it every minute. */
async function nextMinute(deps: AppDeps = app.deps) {
  clock = new Date(clock.getTime() + 60_000);
  return scheduledSmsCheck(deps);
}

/** Runs with console.info, console.warn and console.error captured; returns what was logged. */
async function logged(run: () => Promise<unknown>): Promise<string> {
  const { info, warn, error } = console;
  const lines: string[] = [];
  console.info = console.warn = console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    await run();
  } finally {
    Object.assign(console, { info, warn, error });
  }
  return lines.join('\n');
}

/**
 * Plays a booking call like phoneCall, running `beforeReadBack` in the window an admin's switch can fall
 * into: after the token is booked (the choice step, which records the confirmation, or marks the booking
 * skipped, before Exotel gets its answer) and before Exotel asks for the read-back (the booked step).
 */
async function callSwitchedBeforeReadBack(clinic: TestClinic, from: string, callSid: string, beforeReadBack: () => Promise<void>) {
  const call = { callSid, from, to: clinic.exophone };
  const keys = ['1', '1', ''];
  let ran = false;
  const events = await runCall({
    request: async (stepName, digits) => {
      if (stepName === 'booked' && !ran) {
        ran = true;
        await beforeReadBack();
      }
      return app.handler(new Request(`${ORIGIN}/api/exotel/${EXOTEL_SECRET}/${stepName}?${exotelQuery(call, digits)}`));
    },
    press: async () => (keys.length ? keys.shift()! : null),
  }, { flows: DESIGN_FLOWS });
  app.sms.endCall(call.callSid);
  const readBack = events.find((e): e is Extract<CallEvent, { type: 'say' }> => e.type === 'say' && e.step === 'booked');
  return { events, ran, readBack: readBack ? await wordsHeard(app, readBack) : null };
}

describe("a clinic's own booking SMS switch", () => {
  it('sends the confirmation for a clinic switched on, and records, promises and sends nothing for one switched off, side by side', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await createClinic(app.t.db, { name: 'Clinic A SMS On' });
    const b = await createClinic(app.t.db, { name: 'Clinic B SMS Off', settings: { booking_sms_enabled: false } });
    const fromA = '+919845300001';
    const fromB = '+919845300002';
    const callA = await phoneCall(app, a, ['1', '1', ''], fromA);
    let callB: Awaited<ReturnType<typeof phoneCall>> | undefined;
    const log = await logged(async () => {
      callB = await phoneCall(app, b, ['1', '1', ''], fromB);
    });
    expect(callA.heard[2]).toContain(PROMISE);
    // B's caller still hears their token, with no SMS promised.
    expect(callB!.heard[2]).toMatch(/^Your token with Doctor .+? is booked\. Token number \d+/);
    expect(callB!.heard[2]).not.toContain('SMS');
    await app.settle();

    expect(app.sms.to(fromA)).toHaveLength(1);
    expect(await smsRows(a)).toEqual([expect.objectContaining({ status: 'accepted', attempts: 1 })]);
    expect(await bookings(a)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'accepted' })]);
    // B: no message recorded or sent, and the booking says why there is none.
    expect(app.sms.to(fromB)).toEqual([]);
    expect(await smsRows(b)).toEqual([]);
    const [bookingB] = await bookings(b);
    expect(bookingB).toMatchObject({ status: 'booked', sms_status: 'skipped' });
    expect(log).toContain(`SMS confirmation not recorded (clinic_sms_off: booking SMS isn't switched on for this clinic) for appointment ${bookingB.id}`);
    expect(log).not.toContain(fromB.slice(3));

    // Neither a repeated request nor the scheduled check records or sends one for B later.
    expect(await queueBookingConfirmation(app.deps, b.businessId, bookingB.id)).toBeNull();
    expect(await reconcileBookingSms(app.deps)).toMatchObject({ queued: 0, sent: 0, errors: 0 });
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(fromB)).toEqual([]);
    expect(await smsRows(b)).toEqual([]);
    expect(app.sms.to(fromA)).toHaveLength(1);
  });

  it("gives a clinic at the database's own default (off) nothing, like every clinic that 0010 finds", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Default Off Clinic', settings: { booking_sms_enabled: undefined } });
    expect((await app.t.db.query(`SELECT booking_sms_enabled FROM businesses WHERE id = $1`, [clinic.businessId])).rows).toEqual([{ booking_sms_enabled: false }]);
    const from = '+919845300003';
    let made: Awaited<ReturnType<typeof phoneCall>> | undefined;
    await logged(async () => {
      made = await phoneCall(app, clinic, ['1', '1', ''], from);
      await app.settle();
    });
    expect(made!.heard[2]).toMatch(/^Your token with Doctor .+? is booked\. Token number \d+/);
    expect(made!.heard[2]).not.toContain('SMS');
    expect(app.sms.to(from)).toEqual([]);
    expect(await smsRows(clinic)).toEqual([]);
    expect(await bookings(clinic)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'skipped' })]);
    // The admin dashboard shows it off.
    expect((await admin.get(`/api/admin/clinics/${clinic.businessId}`)).body.clinic.bookingSmsEnabled).toBe(false);
  });

  it("sends nothing for either clinic while Kartha's own switch is off, and nothing later for bookings made then", async () => {
    clock = ist('2026-10-15 18:05');
    const on = await createClinic(app.t.db, { name: 'On Clinic Kartha Off' });
    const off = await createClinic(app.t.db, { name: 'Off Clinic Kartha Off', settings: { booking_sms_enabled: false } });
    const karthaOff = karthaSwitchOff();
    const fromOn = '+919845300004';
    const fromOff = '+919845300005';
    const callOn = await phoneCall({ ...app, handler: karthaOff.handler }, on, ['1', '1', ''], fromOn);
    const callOff = await phoneCall({ ...app, handler: karthaOff.handler }, off, ['1', '1', ''], fromOff);
    for (const call of [callOn, callOff]) {
      expect(call.heard[2]).toMatch(/^Your token with Doctor .+? is booked\. Token number \d+/);
      expect(call.heard[2]).not.toContain('SMS');
    }
    await app.settle();
    expect(await scheduledSmsCheck(karthaOff.deps)).toBe('off');
    expect(await reconcileBookingSms(karthaOff.deps)).toMatchObject({ queued: 0, checked: 0, sent: 0 });
    expect(await retryDueSms(karthaOff.deps)).toBe(0);
    for (const [clinic, from] of [[on, fromOn], [off, fromOff]] as const) {
      expect(app.sms.to(from), clinic.businessId).toEqual([]);
      expect(await smsRows(clinic)).toEqual([]);
      expect(await bookings(clinic)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'skipped' })]);
    }
    // The clinic's dashboard says off for both, whatever the clinic's own switch says.
    const owner = await signInAsOwnerOf(app, on.businessId, 'on-clinic-owner@clinic.example');
    expect((await owner.use(karthaOff.handler).get('/api/overview')).body.confirmationSms).toBe(false);
    expect((await owner.use(karthaOff.handler).get('/api/auth/me')).body.business.confirmationSms).toBe(false);
    expect((await owner.use(app.handler).get('/api/overview')).body.confirmationSms).toBe(true);

    // Kartha's switch back on: nothing is sent for the bookings made while it was off.
    expect(await reconcileBookingSms(app.deps)).toMatchObject({ queued: 0, sent: 0 });
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(fromOn)).toEqual([]);
    expect(app.sms.to(fromOff)).toEqual([]);
  });

  it('promises no SMS for a booking made while its clinic was off, even if the clinic is switched on before the read-back', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Switched On Before Read-back Clinic', settings: { booking_sms_enabled: false } });
    const from = '+919845300041';
    // The exact window: the token is booked while the clinic is off (the booking is marked skipped at once),
    // then a Kartha admin switches the clinic on before Exotel asks for the read-back.
    const call = await callSwitchedBeforeReadBack(clinic, from, 'switchonbeforereadback01', async () => {
      expect(await bookings(clinic)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'skipped' })]);
      expect((await switchSms(clinic, true)).status).toBe(200);
    });
    expect(call.ran).toBe(true);
    // The caller still hears their token, and no SMS is promised.
    expect(call.readBack).toMatch(/^Your token with Doctor .+? is booked\. Token number \d+/);
    expect(call.readBack).not.toContain('SMS');
    expect(call.events.filter((e) => e.type === 'failed')).toEqual([]);
    expect(call.events.at(-1)).toEqual({ type: 'hangup', reason: 'flow_end' });
    // Decided once, as it was booked: skipped, with nothing recorded or sent, then or later.
    await app.settle();
    expect(await nextMinute()).toBe('checked');
    expect(await bookings(clinic)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'skipped' })]);
    expect(await smsRows(clinic)).toEqual([]);
    expect(app.sms.to(from)).toEqual([]);
  });

  it('promises no SMS when the clinic is switched off between the booking and the read-back, and sends none', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Switched Off Before Read-back Clinic' });
    const from = '+919845300042';
    const call = await callSwitchedBeforeReadBack(clinic, from, 'switchoffbeforereadback1', async () => {
      // Booked while the clinic was on: its confirmation waits for the end of the call.
      expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'waiting' })]);
      expect((await switchSms(clinic, false)).status).toBe(200);
    });
    expect(call.ran).toBe(true);
    expect(call.readBack).toMatch(/^Your token with Doctor .+? is booked\. Token number \d+/);
    expect(call.readBack).not.toContain('SMS');
    await app.settle();
    expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'failed', error: 'clinic_sms_off' })]);
    expect(app.sms.to(from)).toEqual([]);
  });

  it('ends a waiting confirmation unsent once its clinic is switched off, and never sends it after it is switched back on', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Switched Off Waiting Clinic' });
    const from = '+919845300006';
    const { call, heard } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    expect(heard[2]).toContain(PROMISE); // on at the time of the call
    await app.settle(); // the watches find the call still live
    expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'waiting', attempts: 0 })]);

    expect((await switchSms(clinic, false)).status).toBe(200);
    app.sms.endCall(call.callSid);
    const log = await logged(() => nextMinute());
    expect(app.sms.to(from)).toEqual([]);
    const [row] = await smsRows(clinic);
    expect(row).toMatchObject({ status: 'failed', error: 'clinic_sms_off' });
    expect(log).toContain(`SMS ${row.id} not sent (clinic_sms_off)`);
    expect(await bookings(clinic)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'failed' })]);

    // The dashboards: never sent, and Kartha's admins see why.
    const detail = (await admin.get(`/api/admin/clinics/${clinic.businessId}/appointments/${row.appointment_id}`)).body;
    expect(detail.sms).toMatchObject({ status: 'failed', failure: 'not_sent', admin: { error: 'clinic_sms_off', smsSid: null } });
    expect(smsSummary(detail.sms, 'failed', String)).toMatch(/^Not sent \(.+\): it never reached Exotel, and Kartha has stopped trying\.$/);
    expect(smsReasonText('clinic_sms_off', 'failed')).toBe('booking SMS was switched off for this clinic when it was due');

    expect((await switchSms(clinic, true)).status).toBe(200);
    expect(await nextMinute()).toBe('checked');
    expect(await retryDueSms(app.deps)).toBe(0);
    expect(app.sms.to(from)).toEqual([]);
    expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'failed', error: 'clinic_sms_off' })]);
  });

  it("doesn't retry an SMS that never reached Exotel once its clinic is switched off", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Switched Off Retry Clinic' });
    const from = '+919845300007';
    app.sms.failNext(connectionError('ECONNREFUSED')); // the first attempt never reaches Exotel
    await logged(async () => {
      await phoneCall(app, clinic, ['1', '1', ''], from);
      await app.settle();
    });
    expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'retry', error: 'no_connection', attempts: 1 })]);
    expect((await switchSms(clinic, false)).status).toBe(200);
    clock = new Date(clock.getTime() + SMS_RETRY_DELAYS_MS[0]);
    await logged(() => retryDueSms(app.deps));
    expect(app.sms.to(from)).toEqual([]);
    expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'failed', error: 'clinic_sms_off' })]);
    expect(await bookings(clinic)).toEqual([expect.objectContaining({ sms_status: 'failed' })]);
  });

  it('keeps an SMS whose outcome is unknown as it is, whatever the switch does after: never sent again, never called failed', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Unconfirmed Switch Clinic' });
    const from = '+919845300008';
    app.sms.failNext(new Response(JSON.stringify({ RestException: { Status: 503, Message: 'Service unavailable' } }), { status: 503 }));
    await logged(async () => {
      await phoneCall(app, clinic, ['1', '1', ''], from);
      await app.settle();
    });
    expect(app.sms.to(from)).toHaveLength(1); // Exotel was asked once; it may have taken it
    expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'unconfirmed', error: 'http_503' })]);
    for (const enabled of [false, true]) {
      expect((await switchSms(clinic, enabled)).status).toBe(200);
      await logged(async () => {
        await nextMinute();
        await retryDueSms(app.deps);
      });
      expect(app.sms.to(from)).toHaveLength(1);
      expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'unconfirmed', error: 'http_503' })]);
    }
  });

  it("still sends nothing for a booking cancelled before its call ends, with the clinic's SMS on", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Cancelled Booking Clinic' });
    const from = '+919845300009';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    await app.settle();
    const [booking] = await bookings(clinic);
    const cancelled = await admin.post(`/api/admin/clinics/${clinic.businessId}/appointments/${booking.id}/cancel`, { reason: 'Patient called back' });
    expect(cancelled.status).toBe(200);
    app.sms.endCall(call.callSid);
    await logged(() => nextMinute());
    expect(app.sms.to(from)).toEqual([]);
    expect(await smsRows(clinic)).toEqual([expect.objectContaining({ status: 'failed', error: 'booking_changed' })]);
    expect(await bookings(clinic)).toEqual([expect.objectContaining({ status: 'cancelled', sms_status: 'failed' })]);
  });

  it("sends a clinic's confirmation once, however often Exotel repeats a step and however many checks find the call over", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Repeated Steps Clinic' });
    const from = '+919845300010';
    const { call } = await phoneCall(app, clinic, ['1', '1', ''], from, { keepLive: true });
    expect((await step(call, 'booked')).status).toBe(200);
    expect((await step(call, 'call-end')).status).toBe(200);
    app.sms.endCall(call.callSid);
    await Promise.all([app.settle(), reconcileBookingSms(app.deps), scheduledSmsCheck(app.deps)]);
    await app.settle();
    expect(await nextMinute()).toBe('checked');
    expect(app.sms.to(from)).toHaveLength(1);
    const rows = await smsRows(clinic);
    expect(rows).toEqual([expect.objectContaining({ status: 'accepted', attempts: 1 })]);
    expect(await queueBookingConfirmation(app.deps, clinic.businessId, rows[0].appointment_id)).toBeNull();
    expect(app.sms.to(from)).toHaveLength(1);
  });
});

describe('the switch in Kartha’s admin dashboard', () => {
  it('lets an admin switch a clinic on and off, records each change in its activity, and changes nothing when asked for what it is', async () => {
    clock = ist('2026-10-15 09:00');
    const created = await admin.post('/api/admin/clinics', { name: 'Switch Activity Clinic', city: 'Mysuru' });
    expect(created.status).toBe(201);
    const id = created.body.clinic.id;
    const clinic = { businessId: id } as TestClinic;
    // Every clinic starts off, and the admin sees Kartha's own switch with it.
    const detail = (await admin.get(`/api/admin/clinics/${id}`)).body;
    expect(detail.clinic.bookingSmsEnabled).toBe(false);
    expect(detail.bookingSmsService).toBe('exotel');

    const on = await switchSms(clinic, true);
    expect(on.status).toBe(200);
    expect(on.body.clinic).toMatchObject({ id, bookingSmsEnabled: true });
    expect((await switchSms(clinic, true)).body.clinic.bookingSmsEnabled).toBe(true); // again: no change
    const off = await switchSms(clinic, false);
    expect(off.body.clinic.bookingSmsEnabled).toBe(false);
    expect((await switchSms(clinic, false)).status).toBe(200);

    const { rows } = await app.t.db.query<{ action: string; actor: string; details: unknown }>(
      `SELECT action, actor, details FROM audit_events WHERE business_id = $1 AND action LIKE 'booking_sms%' ORDER BY id`,
      [id],
    );
    expect(rows).toEqual([
      { action: 'booking_sms_switched_on', actor: 'admin', details: null },
      { action: 'booking_sms_switched_off', actor: 'admin', details: null },
    ]);
    const activity = (await admin.get(`/api/admin/clinics/${id}/activity`)).body.events.map((e: { action: string }) => e.action);
    expect(activity).toEqual(expect.arrayContaining(['booking_sms_switched_on', 'booking_sms_switched_off']));
  });

  it('refuses anything but true or false and an unknown clinic, and ignores any other field', async () => {
    const clinic = await createClinic(app.t.db, { name: 'Validated Switch Clinic', settings: { booking_sms_enabled: false } });
    for (const enabled of ['true', 1, null, undefined, 'yes']) {
      const res = await switchSms(clinic, enabled);
      expect([res.status, res.body.error.code], String(enabled)).toEqual([400, 'invalid_request']);
    }
    expect((await admin.call('PUT', `/api/admin/clinics/${clinic.businessId}/booking-sms`, {})).status).toBe(400);
    expect((await admin.get(`/api/admin/clinics/${clinic.businessId}`)).body.clinic.bookingSmsEnabled).toBe(false);
    const unknown = await admin.call('PUT', '/api/admin/clinics/00000000-0000-4000-8000-000000000000/booking-sms', { enabled: true });
    expect([unknown.status, unknown.body.error.code]).toEqual([404, 'not_found']);
    // Any other field is ignored, as on every route: the clinic is always the one in the URL.
    const other = await createClinic(app.t.db, { name: 'Untouched Other Clinic', settings: { booking_sms_enabled: false } });
    const extra = await admin.call('PUT', `/api/admin/clinics/${clinic.businessId}/booking-sms`, { enabled: true, businessId: other.businessId, booking_sms_enabled: false });
    expect(extra.status).toBe(200);
    expect(extra.body.clinic).toMatchObject({ id: clinic.businessId, bookingSmsEnabled: true });
    expect((await admin.get(`/api/admin/clinics/${other.businessId}`)).body.clinic.bookingSmsEnabled).toBe(false);
  });

  it("keeps the switch Kartha's: a clinic's owner can neither switch it nor set it through their own settings", async () => {
    const clinic = await createClinic(app.t.db, { name: 'Owner Cannot Switch Clinic', settings: { booking_sms_enabled: false } });
    const owner = await signInAsOwnerOf(app, clinic.businessId, 'cannot-switch-owner@clinic.example');
    const own = await owner.call('PUT', `/api/admin/clinics/${clinic.businessId}/booking-sms`, { enabled: true });
    expect([own.status, own.body.error.code]).toEqual([403, 'forbidden']);
    await owner.patch('/api/business', { bookingSmsEnabled: true, booking_sms_enabled: true, confirmationSms: true });
    await admin.patch(`/api/admin/clinics/${clinic.businessId}`, { bookingSmsEnabled: true, booking_sms_enabled: true });
    expect((await app.t.db.query(`SELECT booking_sms_enabled FROM businesses WHERE id = $1`, [clinic.businessId])).rows).toEqual([{ booking_sms_enabled: false }]);
    // The owner sees the outcome only: off, in the overview and in Settings.
    expect((await owner.get('/api/overview')).body.confirmationSms).toBe(false);
    expect((await owner.get('/api/auth/me')).body.business.confirmationSms).toBe(false);
    expect((await switchSms(clinic, true)).status).toBe(200);
    expect((await owner.get('/api/overview')).body.confirmationSms).toBe(true);
    expect((await owner.get('/api/auth/me')).body.business.confirmationSms).toBe(true);
  });

  it('answers plainly, and changes nothing, on a database without 0010; /api/health names the migration', async () => {
    const clinic = await createClinic(app.t.db, { name: 'Unmigrated Switch Clinic', settings: { booking_sms_enabled: false } });
    expect(await missingSmsMigration(app.deps)).toBeNull();
    await app.t.db.query(`ALTER TABLE businesses RENAME COLUMN booking_sms_enabled TO booking_sms_enabled_hidden`);
    try {
      const res = await switchSms(clinic, true);
      expect(res.status).toBe(503);
      expect(res.body.error).toMatchObject({ code: 'not_migrated', message: CLINIC_SMS_SWITCH_NOT_MIGRATED });
      // The admin dashboard still shows the clinic, with booking SMS off.
      expect((await admin.get(`/api/admin/clinics/${clinic.businessId}`)).body.clinic.bookingSmsEnabled).toBe(false);
      expect(await missingSmsMigration(app.deps)).toBe(SMS_CLINIC_SWITCH_MISSING);
      const health = await (await app.handler(new Request(`${ORIGIN}/api/health`))).json();
      expect(health.notify.bookingSms.problems).toEqual([SMS_CLINIC_SWITCH_MISSING]);
    } finally {
      await app.t.db.query(`ALTER TABLE businesses RENAME COLUMN booking_sms_enabled_hidden TO booking_sms_enabled`);
    }
    expect((await app.t.db.query(`SELECT booking_sms_enabled FROM businesses WHERE id = $1`, [clinic.businessId])).rows).toEqual([{ booking_sms_enabled: false }]);
    expect(await missingSmsMigration(app.deps)).toBeNull();
  });
});
