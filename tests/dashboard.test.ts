import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { bookSlot, getBookingBusiness, getDoctor } from '../src/server/booking/book.ts';
import { bookFromDashboard } from '../src/server/booking/manage.ts';
import { createDatabase } from '../src/server/db/client.ts';
import { CANCEL_BOOKING_QUESTION } from '../src/shared/domain.ts';
import { createTestApp, type Browser, type TestApp } from './helpers/app.ts';
import { createClinic, ist, phoneCall, signInAsAdmin, signInAsOwnerOf, type TestClinic } from './helpers/booking.ts';

/**
 * The clinic dashboard's calendar and bookings against the real database rules, and against the phone
 * menu: every scenario reads what the other side wrote. Fictional clinics, doctors and numbers only.
 */
let app: TestApp;
let clock = ist('2026-10-15 09:00'); // a Thursday morning, before the first session
beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
});
afterEach(async () => {
  await app.settle(); // confirmations after phone bookings
});
afterAll(async () => {
  await app?.stop();
});

const THURSDAY = '2026-10-15';
const FRIDAY = '2026-10-16';
const CALLER = '+919845012345';
let ownerCounter = 0;

/** A booking-enabled clinic (Mon-Sat 10:00-13:00 and 17:00-20:00, 15-minute tokens 1-24) and its signed-in owner. */
async function clinicWithOwner(options: Parameters<typeof createClinic>[1] = {}): Promise<{ clinic: TestClinic; owner: Browser; doctorId: string }> {
  const clinic = await createClinic(app.t.db, options);
  const owner = await signInAsOwnerOf(app, clinic.businessId, `owner-${++ownerCounter}@clinic.example`, 'Dr. Meera Owner');
  return { clinic, owner, doctorId: Object.values(clinic.doctors)[0] };
}

const slotsOf = async (owner: Browser, doctorId: string, date: string) => {
  const res = await owner.get(`/api/doctors/${doctorId}/slots?from=${date}&to=${date}`);
  expect(res.status).toBe(200);
  return res.body.days[0];
};
const slot = async (owner: Browser, doctorId: string, date: string, token: number) => (await slotsOf(owner, doctorId, date)).slots.find((s: { token: number }) => s.token === token);
const book = (owner: Browser, doctorId: string, date: string, token: number, extra: Record<string, unknown> = {}) =>
  owner.post('/api/appointments', { doctorId, date, token, status: 'prebooked', ...extra });

describe('doctors and their weekly hours', () => {
  it('adds doctors with the next free phone key, and saves their hours for the calendar and the phone menu', async () => {
    clock = ist('2026-10-15 09:00');
    const owner = app.browser();
    await owner.signUpWithBusiness('new-clinic@clinic.example', 'Lakeview Clinic (test)');
    const asha = await owner.post('/api/doctors', { name: 'Dr. Asha Rao', specialty: 'General physician' });
    expect(asha.status).toBe(201);
    expect(asha.body.doctor).toMatchObject({ name: 'Dr. Asha Rao', specialty: 'General physician', menuKey: 1, slotMinutes: 15, active: true });
    expect((await owner.post('/api/doctors', { name: 'Dr. Vikram Shah', slotMinutes: 20 })).body.doctor).toMatchObject({ menuKey: 2, slotMinutes: 20 });
    const duplicate = await owner.post('/api/doctors', { name: 'dr. asha rao' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('doctor_exists');

    const hours = [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start: '10:00', end: '13:00' }));
    const saved = await owner.call('PUT', `/api/doctors/${asha.body.doctor.id}/schedule`, { hours, slotMinutes: 15 });
    expect(saved.status).toBe(200);
    expect(saved.body.saved).toBe(true);
    expect(saved.body.days.find((d: { weekday: number }) => d.weekday === 4)).toEqual({ weekday: 4, tokensBefore: 0, tokensAfter: 12 });
    const listed = (await owner.get('/api/doctors')).body.doctors.find((d: { id: string }) => d.id === asha.body.doctor.id);
    expect(listed.hours).toHaveLength(6);
    expect(listed.hours[0]).toEqual({ weekday: 1, start: '10:00', end: '13:00' });
    expect((await slotsOf(owner, asha.body.doctor.id, THURSDAY)).slots).toHaveLength(12);

    const audit = await app.t.db.query(`SELECT action, actor FROM audit_events WHERE details->>'doctorId' = $1 ORDER BY id`, [asha.body.doctor.id]);
    expect(audit.rows).toEqual([
      { action: 'doctor_added', actor: 'clinic' },
      { action: 'schedule_changed', actor: 'clinic' },
    ]);
  });

  it('refuses hours that overlap or end before they start, and a key another doctor uses', async () => {
    const { owner, clinic } = await clinicWithOwner({ doctors: [{ name: 'Dr. One', key: 1 }, { name: 'Dr. Two', key: 2 }] });
    const doctorId = clinic.doctors['Dr. One'];
    const overlap = await owner.call('PUT', `/api/doctors/${doctorId}/schedule`, {
      hours: [
        { weekday: 1, start: '10:00', end: '13:00' },
        { weekday: 1, start: '12:00', end: '14:00' },
      ],
      slotMinutes: 15,
    });
    expect(overlap.status).toBe(400);
    expect(overlap.body.error.fields.hours).toMatch(/Monday: 10:00-13:00 and 12:00-14:00 overlap/);
    expect((await owner.call('PUT', `/api/doctors/${doctorId}/schedule`, { hours: [{ weekday: 2, start: '13:00', end: '10:00' }], slotMinutes: 15 })).status).toBe(400);
    const key = await owner.patch(`/api/doctors/${doctorId}`, { menuKey: 2 });
    expect(key.status).toBe(409);
    expect(key.body.error.code).toBe('key_taken');
    expect((await owner.patch(`/api/doctors/${doctorId}`, { menuKey: 9 })).status).toBe(400);
  });

  it('refuses an oversized hours list on its size alone, without checking each entry (Zod GHSA-mrhx-c7xc-m3w5)', async () => {
    const { owner, doctorId } = await clinicWithOwner();
    // 10,000 malformed entries are about 30 KB, inside the 64 KB body limit. Zod up to 4.6.5 checked every entry
    // and recorded an issue for each field of each one; from 4.6.6 the list fails its 42-entry cap first.
    const oversized = await owner.call('PUT', `/api/doctors/${doctorId}/schedule`, { hours: Array.from({ length: 10_000 }, () => ({})), slotMinutes: 15 });
    expect(oversized.status).toBe(400);
    expect(oversized.body.error.code).toBe('invalid_request');
    expect(oversized.body.error.fields).toEqual({ hours: 'Use at most 6 sessions a day.' });
  });

  it('refuses new hours or a new slot length that would move an upcoming booking, and lists it', async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, doctorId } = await clinicWithOwner();
    const booked = await book(owner, doctorId, THURSDAY, 5, { status: 'booked', patientName: 'Kavya' }); // 11:00-11:15
    expect(booked.status).toBe(201);
    const earlier = [1, 2, 3, 4, 5, 6].flatMap((weekday) => [
      { weekday, start: '09:00', end: '13:00' },
      { weekday, start: '17:00', end: '20:00' },
    ]);

    const preview = await owner.call('PUT', `/api/doctors/${doctorId}/schedule`, { hours: earlier, slotMinutes: 15, preview: true });
    expect(preview.status).toBe(200);
    expect(preview.body.saved).toBe(false);
    expect(preview.body.conflicts).toEqual([
      { appointment: expect.objectContaining({ token: 5, startsAt: ist('2026-10-15 11:00').toISOString() }), newTime: { startsAt: ist('2026-10-15 10:00').toISOString(), endsAt: ist('2026-10-15 10:15').toISOString() } },
    ]);
    const refused = await owner.call('PUT', `/api/doctors/${doctorId}/schedule`, { hours: earlier, slotMinutes: 15 });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('schedule_conflict');
    expect(refused.body.error.details.conflicts).toHaveLength(1);
    expect((await slot(owner, doctorId, THURSDAY, 5)).startsAt).toBe(ist('2026-10-15 11:00').toISOString()); // unchanged

    const slower = await owner.patch(`/api/doctors/${doctorId}`, { slotMinutes: 20 });
    expect(slower.status).toBe(409);
    expect(slower.body.error.code).toBe('schedule_conflict');

    // A longer evening keeps every booked token's time, so it goes through.
    const longer = [1, 2, 3, 4, 5, 6].flatMap((weekday) => [
      { weekday, start: '10:00', end: '13:00' },
      { weekday, start: '17:00', end: '21:00' },
    ]);
    expect((await owner.call('PUT', `/api/doctors/${doctorId}/schedule`, { hours: longer, slotMinutes: 15 })).status).toBe(200);
    expect((await slotsOf(owner, doctorId, THURSDAY)).slots).toHaveLength(28);

    // Once the booking is cancelled, nothing stands in the way.
    await owner.post(`/api/appointments/${booked.body.appointment.id}/cancel`, {});
    expect((await owner.call('PUT', `/api/doctors/${doctorId}/schedule`, { hours: earlier, slotMinutes: 15 })).status).toBe(200);
  });

  it('switches a doctor with upcoming bookings off only once they are acknowledged, keeping the bookings', async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, clinic } = await clinicWithOwner({ doctors: [{ name: 'Dr. Leaving', key: 1 }, { name: 'Dr. Staying', key: 2 }] });
    const leaving = clinic.doctors['Dr. Leaving'];
    const booking = (await book(owner, leaving, FRIDAY, 1, { status: 'booked' })).body.appointment;
    const first = await owner.patch(`/api/doctors/${leaving}`, { active: false });
    expect(first.status).toBe(409);
    expect(first.body.error.code).toBe('doctor_has_bookings');
    expect(first.body.error.details.bookings.map((b: { id: string }) => b.id)).toEqual([booking.id]);
    const off = await owner.patch(`/api/doctors/${leaving}`, { active: false, acknowledgeBookings: true });
    expect(off.status).toBe(200);
    expect(off.body.doctor.active).toBe(false);
    const day = await slotsOf(owner, leaving, FRIDAY);
    expect(day.status).toBe('doctor_inactive');
    expect(day.slots[0]).toMatchObject({ status: 'booked', appointment: { id: booking.id } });
    expect(day.slots[1]).toMatchObject({ status: 'unavailable', reason: 'doctor_inactive', bookable: false });
    // The phone menu now has only one doctor, so it goes straight to Dr. Staying's tokens.
    const call = await phoneCall(app, clinic, ['1', '']);
    expect(call.heard[1]).toMatch(/^For Doctor Staying, the next available token is number 1, today/);
  });
});

describe('the calendar', () => {
  it("shows a doctor's day from the database: booked, pre-booked, cancelled, blocked, past and available slots", async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, clinic, doctorId } = await clinicWithOwner();
    const doctor = (await getDoctor(app.t.db, clinic.businessId, doctorId))!;
    const business = (await getBookingBusiness(app.t.db, clinic.businessId))!;
    // A caller booked token 3 by phone; the clinic pre-booked 5 and cancelled a booking of 7.
    expect((await bookSlot(app.t.db, { business, doctor, date: THURSDAY, token: 3, phone: CALLER, channel: 'phone', language: 'en', now: clock })).ok).toBe(true);
    await book(owner, doctorId, THURSDAY, 5, { patientName: 'Ravi', notes: 'Follow-up' });
    const seven = (await book(owner, doctorId, THURSDAY, 7, { status: 'booked' })).body.appointment;
    await owner.post(`/api/appointments/${seven.id}/cancel`, { reason: 'Patient called' });
    expect((await owner.post('/api/closures', { doctorId, date: THURSDAY, start: '12:00', end: '13:00', reason: 'Staff meeting' })).status).toBe(201);
    clock = ist('2026-10-15 10:20');

    const day = await slotsOf(owner, doctorId, THURSDAY);
    expect(day).toMatchObject({ date: THURSDAY, status: 'open', hours: [{ start: '10:00', end: '13:00' }, { start: '17:00', end: '20:00' }], closure: null });
    expect(day.blocks).toEqual([{ id: expect.any(String), start: '12:00', end: '13:00', reason: 'Staff meeting', scope: 'doctor' }]);
    const status = (token: number) => day.slots.find((s: { token: number }) => s.token === token);
    expect(status(1)).toMatchObject({ status: 'unavailable', reason: 'past', bookable: false, startsAt: ist('2026-10-15 10:00').toISOString() });
    expect(status(3)).toMatchObject({ status: 'booked', bookable: false, appointment: { phone: CALLER, channel: 'phone', status: 'booked', token: 3 } });
    expect(status(4)).toMatchObject({ status: 'available', reason: null, bookable: true });
    expect(status(5)).toMatchObject({ status: 'prebooked', appointment: { patientName: 'Ravi', phone: null, notes: 'Follow-up', channel: 'dashboard' } });
    expect(status(7)).toMatchObject({ status: 'cancelled', bookable: true, appointment: null, cancelled: [{ id: seven.id, cancelReason: 'Patient called' }] });
    for (const token of [9, 10, 11, 12]) expect(status(token)).toMatchObject({ status: 'unavailable', reason: 'blocked' });
    expect(day.counts).toEqual({ available: 15, prebooked: 1, booked: 1, cancelled: 1, unavailable: 6 });
  });

  it("tells a doctor's day off from a working day without bookings, a closed clinic and a doctor's leave", async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, doctorId } = await clinicWithOwner();
    await owner.post('/api/closures', { doctorId, date: FRIDAY, reason: 'Conference' });
    await owner.post('/api/closures', { date: '2026-10-17', reason: 'Clinic holiday' });
    const res = await owner.get(`/api/doctors/${doctorId}/calendar?from=${THURSDAY}&to=2026-10-19`);
    expect(res.status).toBe(200);
    expect(res.body.today).toBe(THURSDAY);
    expect(res.body.days.map((d: { date: string; status: string; slots: number }) => [d.date, d.status, d.slots])).toEqual([
      [THURSDAY, 'open', 24],
      [FRIDAY, 'leave', 24],
      ['2026-10-17', 'closed', 24],
      ['2026-10-18', 'day_off', 0], // a Sunday: no sessions
      ['2026-10-19', 'open', 24],
    ]);
    expect(res.body.days[0].counts).toEqual({ available: 24, prebooked: 0, booked: 0, cancelled: 0, unavailable: 0 });
    expect(res.body.days[1]).toMatchObject({ closure: { reason: 'Conference', scope: 'doctor' }, counts: { unavailable: 24 } });
    expect(res.body.days[2].closure).toMatchObject({ reason: 'Clinic holiday', scope: 'clinic' });
  });

  it('serves six weeks of summaries or one week of slots at a time, for real dates only', async () => {
    const { owner, doctorId } = await clinicWithOwner();
    expect((await owner.get(`/api/doctors/${doctorId}/calendar?from=2026-10-01&to=2026-11-11`)).status).toBe(200);
    expect((await owner.get(`/api/doctors/${doctorId}/calendar?from=2026-10-01&to=2026-11-12`)).status).toBe(400);
    expect((await owner.get(`/api/doctors/${doctorId}/slots?from=2026-10-15&to=2026-10-21`)).body.days).toHaveLength(7);
    expect((await owner.get(`/api/doctors/${doctorId}/slots?from=2026-10-15&to=2026-10-22`)).status).toBe(400);
    expect((await owner.get(`/api/doctors/${doctorId}/slots?from=2026-02-30`)).status).toBe(400);
    expect((await owner.get(`/api/doctors/${doctorId}/slots?from=2026-10-16&to=2026-10-15`)).status).toBe(400);
  });
});

describe('pre-booking, booking and cancelling', () => {
  it('pre-books an available slot, which the phone menu then never offers', async () => {
    clock = ist('2026-10-15 18:05'); // the menu would offer token 18 (18:15)
    const { owner, clinic, doctorId } = await clinicWithOwner();
    const res = await book(owner, doctorId, THURSDAY, 18, { patientName: 'Anita' });
    expect(res.status).toBe(201);
    expect(res.body.appointment).toMatchObject({ token: 18, status: 'prebooked', phone: null, patientName: 'Anita', channel: 'dashboard', startsAt: ist('2026-10-15 18:15').toISOString() });
    expect(await slot(owner, doctorId, THURSDAY, 18)).toMatchObject({ status: 'prebooked', bookable: false });

    const call = await phoneCall(app, clinic, ['1', '1', '']);
    expect(call.heard[1]).toContain('number 19');
    expect(call.heard[2]).toContain('Token number 19');
    const live = await app.t.db.query(`SELECT token, status, channel FROM appointments WHERE business_id = $1 ORDER BY token`, [clinic.businessId]);
    expect(live.rows).toEqual([
      { token: 18, status: 'prebooked', channel: 'dashboard' },
      { token: 19, status: 'booked', channel: 'phone' },
    ]);
  });

  it("shows a phone booking in the calendar with the caller's number", async () => {
    clock = ist('2026-10-15 18:05');
    const { owner, clinic, doctorId } = await clinicWithOwner();
    await phoneCall(app, clinic, ['1', '1', ''], '+919845000777');
    const booked = await slot(owner, doctorId, THURSDAY, 18);
    expect(booked).toMatchObject({ status: 'booked', appointment: { phone: '+919845000777', channel: 'phone', status: 'booked' } });
    const detail = await owner.get(`/api/appointments/${booked.appointment.id}`);
    expect(detail.body.history).toEqual([{ event: 'created', actor: 'caller', by: 'The caller, on the phone menu', at: expect.any(String), details: { status: 'booked', channel: 'phone' } }]);
    expect((await owner.get('/api/overview')).body.upcoming.map((a: { id: string }) => a.id)).toContain(booked.appointment.id);
  });

  it('confirms a pre-booking into a booking, keeping one row and its history', async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, doctorId } = await clinicWithOwner();
    const pre = (await book(owner, doctorId, FRIDAY, 2, { phone: '98450 11111' })).body.appointment;
    expect(pre.phone).toBe('+919845011111');
    const confirmed = await owner.post(`/api/appointments/${pre.id}/confirm`);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.appointment).toMatchObject({ id: pre.id, status: 'booked' });
    expect((await owner.post(`/api/appointments/${pre.id}/confirm`)).body.error.code).toBe('already_confirmed');
    const detail = (await owner.get(`/api/appointments/${pre.id}`)).body;
    expect(detail.appointment).toMatchObject({ status: 'booked', doctorName: 'Dr. Ramesh Kumar' });
    expect(detail.history.map((h: { event: string; by: string }) => [h.event, h.by])).toEqual([
      ['created', 'Dr. Meera Owner'],
      ['confirmed', 'Dr. Meera Owner'],
    ]);
  });

  it('texts only callers who book by phone: a booking made in the clinic’s or Kartha’s dashboard sends the patient nothing', async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, clinic, doctorId } = await clinicWithOwner();
    const admin = await signInAsAdmin(app, `sms-admin-${++ownerCounter}@kartha.example`);
    // Booking SMS is on in these tests: a phone booking at this clinic gets its confirmation.
    await phoneCall(app, clinic, ['1', '1', ''], '+919845033301');
    await app.settle();
    expect(app.sms.to('+919845033301')).toHaveLength(1);

    // Booked at once, pre-booked then confirmed, and booked by a Kartha admin: each with a mobile number.
    expect((await book(owner, doctorId, FRIDAY, 1, { status: 'booked', phone: '98450 33302' })).status).toBe(201);
    const pre = (await book(owner, doctorId, FRIDAY, 2, { phone: '98450 33303' })).body.appointment;
    expect((await owner.post(`/api/appointments/${pre.id}/confirm`)).status).toBe(200);
    const byAdmin = await admin.post(`/api/admin/clinics/${clinic.businessId}/appointments`, { doctorId, date: FRIDAY, token: 3, status: 'booked', phone: '98450 33304' });
    expect(byAdmin.status).toBe(201);
    expect(app.pendingWork()).toBe(0); // nothing waits to be sent after the response either
    await app.settle();

    for (const phone of ['+919845033302', '+919845033303', '+919845033304']) expect(app.sms.to(phone), phone).toEqual([]);
    const rows = await app.t.db.query(
      `SELECT channel, phone, status, sms_status, confirmation_started_at FROM appointments WHERE business_id = $1 ORDER BY appt_date, token`,
      [clinic.businessId],
    );
    expect(rows.rows).toEqual([
      expect.objectContaining({ channel: 'phone', phone: '+919845033301', status: 'booked', sms_status: 'accepted' }),
      { channel: 'dashboard', phone: '+919845033302', status: 'booked', sms_status: null, confirmation_started_at: null },
      { channel: 'dashboard', phone: '+919845033303', status: 'booked', sms_status: null, confirmation_started_at: null },
      { channel: 'admin', phone: '+919845033304', status: 'booked', sms_status: null, confirmation_started_at: null },
    ]);
    const sent = await app.t.db.query(`SELECT to_phone FROM sms_messages WHERE business_id = $1`, [clinic.businessId]);
    expect(sent.rows).toEqual([{ to_phone: '+919845033301' }]);
  });

  it('cancels a booking without deleting it, and frees the slot for the phone menu and the dashboard', async () => {
    // Booked a minute before the phone booking below: both take the test's clock, so the rows keep their order.
    clock = ist('2026-10-15 18:04');
    const { owner, clinic, doctorId } = await clinicWithOwner();
    const ownerId = (await owner.get('/api/auth/me')).body.user.id;
    const booking = (await book(owner, doctorId, THURSDAY, 18, { status: 'booked', phone: '9845022222' })).body.appointment;
    clock = ist('2026-10-15 18:05');
    expect(CANCEL_BOOKING_QUESTION).toBe('Are you sure you want to cancel this booking?');

    const cancelled = await owner.post(`/api/appointments/${booking.id}/cancel`, { reason: 'Patient is travelling' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.appointment).toMatchObject({ id: booking.id, status: 'cancelled', cancelReason: 'Patient is travelling', cancelledAt: clock.toISOString() });
    const row = await app.t.db.query(`SELECT status, cancelled_by, cancelled_at FROM appointments WHERE id = $1`, [booking.id]);
    expect(row.rows).toEqual([{ status: 'cancelled', cancelled_by: ownerId, cancelled_at: clock }]);
    expect(await slot(owner, doctorId, THURSDAY, 18)).toMatchObject({ status: 'cancelled', bookable: true, appointment: null });
    expect((await owner.post(`/api/appointments/${booking.id}/cancel`, {})).body.error.code).toBe('already_cancelled');
    expect((await owner.post(`/api/appointments/${booking.id}/confirm`)).body.error.code).toBe('already_cancelled');
    expect((await owner.patch(`/api/appointments/${booking.id}`, { notes: 'x' })).status).toBe(409);

    // The phone menu offers token 18 again, and books it as a new row.
    const call = await phoneCall(app, clinic, ['1', '1', '']);
    expect(call.heard[1]).toContain('number 18');
    const rows = await app.t.db.query(`SELECT token, status, channel FROM appointments WHERE business_id = $1 ORDER BY created_at`, [clinic.businessId]);
    expect(rows.rows).toEqual([
      { token: 18, status: 'cancelled', channel: 'dashboard' },
      { token: 18, status: 'booked', channel: 'phone' },
    ]);
    expect(await slot(owner, doctorId, THURSDAY, 18)).toMatchObject({ status: 'booked', cancelled: [{ id: booking.id }] });
    const history = (await owner.get(`/api/appointments/${booking.id}`)).body.history;
    expect(history.map((h: { event: string }) => h.event)).toEqual(['created', 'cancelled']);
  });

  it("changes a booking's patient details, but a phone booking keeps a number", async () => {
    clock = ist('2026-10-15 18:05');
    const { owner, clinic, doctorId } = await clinicWithOwner();
    await phoneCall(app, clinic, ['1', '1', '']);
    const phoneBooking = (await slot(owner, doctorId, THURSDAY, 18)).appointment;
    const named = await owner.patch(`/api/appointments/${phoneBooking.id}`, { patientName: 'Mahesh', notes: 'Needs a wheelchair' });
    expect(named.body.appointment).toMatchObject({ patientName: 'Mahesh', notes: 'Needs a wheelchair', phone: CALLER });
    const noPhone = await owner.patch(`/api/appointments/${phoneBooking.id}`, { phone: '' });
    expect(noPhone.status).toBe(400);
    expect(noPhone.body.error.fields.phone).toMatch(/keeps a phone number/);
    expect((await owner.patch(`/api/appointments/${phoneBooking.id}`, { phone: '12' })).status).toBe(400);
    const history = (await owner.get(`/api/appointments/${phoneBooking.id}`)).body.history;
    expect(history.at(-1)).toMatchObject({ event: 'updated', actor: 'clinic', details: { fields: ['patientName', 'notes'] } });
  });

  it('refuses a slot that is taken, has started, is blocked, or is too far ahead', async () => {
    clock = ist('2026-10-15 18:05');
    const { owner, doctorId } = await clinicWithOwner();
    expect((await book(owner, doctorId, THURSDAY, 20)).status).toBe(201);
    const taken = await book(owner, doctorId, THURSDAY, 20, { status: 'booked' });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('slot_taken');
    expect((await book(owner, doctorId, THURSDAY, 17)).body.error.code).toBe('slot_unavailable'); // 18:00, started
    expect((await book(owner, doctorId, THURSDAY, 25)).body.error.code).toBe('slot_unavailable'); // no such token
    expect((await book(owner, doctorId, '2026-10-18', 1)).body.error.code).toBe('slot_unavailable'); // Sunday
    expect((await book(owner, doctorId, '2026-12-14', 1)).body.error.code).toBe('slot_unavailable'); // the 61st day, counting today
    expect((await book(owner, doctorId, '2026-12-12', 1)).status).toBe(201); // the 59th day (the 60th is a Sunday)
    await owner.post('/api/closures', { doctorId, date: FRIDAY, start: '10:00', end: '11:00' });
    expect((await book(owner, doctorId, FRIDAY, 4)).body.error.code).toBe('slot_unavailable');
    expect((await book(owner, doctorId, FRIDAY, 5)).status).toBe(201);
    expect((await book(owner, doctorId, THURSDAY, 21, { phone: 'call me' })).status).toBe(400);
  });

  it('lets exactly one of a clinic user and a caller (or two clinic users) have a slot when they book at the same moment', async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, clinic, doctorId } = await clinicWithOwner();
    const business = (await getBookingBusiness(app.t.db, clinic.businessId))!;
    const doctor = (await getDoctor(app.t.db, clinic.businessId, doctorId))!;
    const ownerId = (await owner.get('/api/auth/me')).body.user.id;
    const scope = { businessId: clinic.businessId, actor: 'clinic' as const, userId: ownerId };
    const second = createDatabase(app.t.url, { maxConnections: 1 });
    try {
      for (const token of [6, 7]) {
        const dashboard = (db: typeof app.t.db) =>
          db.transaction((tx) =>
            bookFromDashboard(tx, scope, business, { doctorId, date: THURSDAY, token, status: 'prebooked', patientName: null, phone: null, notes: null }, clock).then(
              () => 'ok',
              (e: { code?: string }) => e.code,
            ),
          );
        const caller = (db: typeof app.t.db) =>
          db.transaction((tx) => bookSlot(tx, { business, doctor, date: THURSDAY, token, phone: CALLER, channel: 'phone', language: 'en', now: clock })).then((r) => (r.ok ? 'ok' : r.reason));
        // Token 6: the clinic and a caller race; token 7: two clinic users race.
        const results = await Promise.all(token === 6 ? [dashboard(app.t.db), caller(second)] : [dashboard(app.t.db), dashboard(second)]);
        expect(results.filter((r) => r === 'ok')).toHaveLength(1);
        expect(results.filter((r) => r !== 'ok')[0]).toMatch(/^(taken|slot_taken)$/);
        const live = await app.t.db.query(`SELECT 1 FROM appointments WHERE doctor_id = $1 AND appt_date = $2 AND token = $3 AND status <> 'cancelled'`, [doctorId, THURSDAY, token]);
        expect(live.rowCount).toBe(1);
      }
    } finally {
      await second.close();
    }
  });

  it('gives an overview of today, the next bookings and the pre-bookings still to confirm, and lists bookings by doctor and status', async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, doctorId, clinic } = await clinicWithOwner({ doctors: [{ name: 'Dr. Ramesh Kumar', key: 1 }, { name: 'Dr. Priya Rao', key: 2 }] });
    const priya = clinic.doctors['Dr. Priya Rao'];
    await book(owner, doctorId, THURSDAY, 1, { status: 'booked', patientName: 'First' });
    const pre = (await book(owner, priya, FRIDAY, 3, { patientName: 'Later' })).body.appointment;
    const gone = (await book(owner, priya, THURSDAY, 4, { status: 'booked' })).body.appointment;
    await owner.post(`/api/appointments/${gone.id}/cancel`, {});

    const overview = (await owner.get('/api/overview')).body;
    expect(overview.today).toBe(THURSDAY);
    expect(overview.doctors.map((d: { doctor: { name: string }; today: { counts: { booked: number; cancelled: number } } }) => [d.doctor.name, d.today.counts.booked, d.today.counts.cancelled])).toEqual([
      ['Dr. Ramesh Kumar', 1, 0],
      ['Dr. Priya Rao', 0, 1],
    ]);
    expect(overview.upcoming.map((a: { patientName: string; doctorName: string }) => [a.patientName, a.doctorName])).toEqual([
      ['First', 'Dr. Ramesh Kumar'],
      ['Later', 'Dr. Priya Rao'],
    ]);
    expect(overview.prebooked.map((a: { id: string }) => a.id)).toEqual([pre.id]);
    // Whether callers get a confirmation SMS: on in these tests, and off (the default) without the switch.
    expect(overview.confirmationSms).toBe(true);
    const smsOff = app.withConfig({ notify: { ...app.config.notify, bookingSms: null, bookingSmsEnabled: false } });
    expect((await owner.use(smsOff).get('/api/overview')).body.confirmationSms).toBe(false);
    owner.use(app.handler);

    const list = (query: string) => owner.get(`/api/appointments?from=${THURSDAY}&to=${FRIDAY}${query}`);
    expect((await list('')).body.appointments).toHaveLength(2);
    expect((await list('&show=cancelled')).body.appointments.map((a: { id: string }) => a.id)).toEqual([gone.id]);
    expect((await list('&show=all')).body.appointments).toHaveLength(3);
    expect((await list(`&doctorId=${priya}`)).body.appointments.map((a: { id: string }) => a.id)).toEqual([pre.id]);
  });

  it("won't change the clinic's time zone while it has upcoming bookings", async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, doctorId } = await clinicWithOwner();
    const booking = (await book(owner, doctorId, FRIDAY, 1, { status: 'booked' })).body.appointment;
    const refused = await owner.patch('/api/business', { timezone: 'Asia/Dubai' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('timezone_in_use');
    await owner.post(`/api/appointments/${booking.id}/cancel`, {});
    expect((await owner.patch('/api/business', { timezone: 'Asia/Dubai', contactPhone: '080 4123 4567' })).body.business).toMatchObject({ timezone: 'Asia/Dubai', contactPhone: '+918041234567' });
  });
});

describe('closed days and blocked times', () => {
  it('needs bookings in the time to be acknowledged, keeps them, and the phone menu skips the time', async () => {
    clock = ist('2026-10-15 19:30');
    const { owner, clinic, doctorId } = await clinicWithOwner({ settings: { booking_days: 3 } });
    const friday = (await book(owner, doctorId, FRIDAY, 1, { status: 'booked', patientName: 'Kept' })).body.appointment;
    const leave = await owner.post('/api/closures', { doctorId, date: FRIDAY, reason: 'Leave' });
    expect(leave.status).toBe(409);
    expect(leave.body.error.code).toBe('closure_has_bookings');
    expect(leave.body.error.details.bookings.map((b: { id: string }) => b.id)).toEqual([friday.id]);
    const acknowledged = await owner.post('/api/closures', { doctorId, date: FRIDAY, reason: 'Leave', acknowledgeBookings: true });
    expect(acknowledged.status).toBe(201);
    expect(acknowledged.body.bookingsKept).toBe(1);
    expect(await slot(owner, doctorId, FRIDAY, 1)).toMatchObject({ status: 'booked', appointment: { id: friday.id } });
    expect(await slot(owner, doctorId, FRIDAY, 2)).toMatchObject({ status: 'unavailable', reason: 'leave' });
    expect((await owner.post('/api/closures', { doctorId, date: FRIDAY, acknowledgeBookings: true })).body.error.code).toBe('already_closed');

    // After today's last token, the menu skips the doctor's leave on Friday and goes on to Saturday.
    const call = await phoneCall(app, clinic, ['1', '9']);
    expect(call.heard[1]).toContain('number 24, today');
    expect((await phoneCall(app, clinic, ['1', '2', '9'])).heard[2]).toContain('number 1, on Saturday 17 October');

    // Reopening Friday makes its free tokens bookable again; a past closure can't be removed.
    expect((await owner.delete(`/api/closures/${acknowledged.body.closure.id}`)).status).toBe(200);
    expect(await slot(owner, doctorId, FRIDAY, 2)).toMatchObject({ status: 'available' });
    await app.t.db.query(`INSERT INTO booking_closures (business_id, closed_on, reason) VALUES ($1, '2026-10-01', 'Past')`, [clinic.businessId]);
    const past = (await app.t.db.query<{ id: string }>(`SELECT id FROM booking_closures WHERE business_id = $1 AND closed_on = '2026-10-01'`, [clinic.businessId])).rows[0];
    expect((await owner.delete(`/api/closures/${past.id}`)).body.error.code).toBe('closure_in_past');
    expect((await owner.post('/api/closures', { date: '2026-10-14' })).status).toBe(400);
  });

  it('blocks part of a day without renumbering tokens, and the phone menu offers the next free slot after it', async () => {
    clock = ist('2026-10-15 09:00');
    const { owner, clinic, doctorId } = await clinicWithOwner();
    const block = await owner.post('/api/closures', { doctorId, date: THURSDAY, start: '10:00', end: '10:30', reason: 'Ward round' });
    expect(block.status).toBe(201);
    expect(block.body.closure).toMatchObject({ date: THURSDAY, start: '10:00', end: '10:30', reason: 'Ward round', doctorId });
    const call = await phoneCall(app, clinic, ['1', '1', '']);
    expect(call.heard[1]).toContain('number 3, today, Thursday 15 October, from 10:30 to 10:45 AM');
    const listed = (await owner.get('/api/closures')).body.closures;
    expect(listed).toEqual([expect.objectContaining({ id: block.body.closure.id, doctorName: 'Dr. Ramesh Kumar', start: '10:00', end: '10:30' })]);
    expect((await owner.post('/api/closures', { doctorId, date: THURSDAY, start: '11:00' })).status).toBe(400);
    expect((await owner.post('/api/closures', { doctorId, date: THURSDAY, start: '11:00', end: '10:00' })).status).toBe(400);
  });
});
