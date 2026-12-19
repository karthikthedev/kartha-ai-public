import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookSlot, findNextOffer, getBookingBusiness, getDoctor, PHONE_LIMIT_LOCK, type BookingBusiness, type Doctor } from '../src/server/booking/book.ts';
import { dateLabel, shortDateLabel, slotLabel, spokenDay, spokenName, timeLabel } from '../src/server/booking/format.ts';
import { addDays, daySlots, localDate, nextFreeSlot, weekdayOf, zonedInstant, type SessionTimes } from '../src/server/booking/slots.ts';
import { createDatabase } from '../src/server/db/client.ts';
import { createClinic, ist, takeTokens, type TestClinic } from './helpers/booking.ts';
import { startTestDatabase, type TestDatabase } from './helpers/database.ts';

const TZ = 'Asia/Kolkata';
const THURSDAY = '2026-10-15';
const FRIDAY = '2026-10-16';
const SATURDAY = '2026-10-17';
const SUNDAY = '2026-10-18';
const weekdays = (from: string, to: string): SessionTimes[] => [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startsAt: from, endsAt: to }));
const twoSessions = [...weekdays('10:00', '13:00'), ...weekdays('17:00', '20:00')];

describe('slot maths (no database)', () => {
  it('numbers tokens through the whole day, morning session first', () => {
    // Given out of order on purpose.
    const slots = daySlots([...weekdays('17:00', '20:00'), ...weekdays('10:00', '13:00')], THURSDAY, 15, TZ);
    expect(slots).toHaveLength(24);
    expect(slots[0]).toEqual({ token: 1, startsAt: ist('2026-10-15 10:00'), endsAt: ist('2026-10-15 10:15') });
    expect(slots[11].startsAt).toEqual(ist('2026-10-15 12:45'));
    expect(slots[12]).toMatchObject({ token: 13, startsAt: ist('2026-10-15 17:00') });
    expect(slots.find((s) => s.token === 19)?.startsAt).toEqual(ist('2026-10-15 18:30'));
  });

  it('offers no slot on a day without sessions, or one that would run past the session', () => {
    expect(daySlots(twoSessions, SUNDAY, 15, TZ)).toEqual([]);
    expect(daySlots([{ weekday: 4, startsAt: '10:00', endsAt: '10:40' }], THURSDAY, 15, TZ).map((s) => s.token)).toEqual([1, 2]);
    // Overlapping sessions don't produce two tokens for the same minutes.
    const overlapping = daySlots([{ weekday: 4, startsAt: '10:00:00', endsAt: '11:00:00' }, { weekday: 4, startsAt: '10:30', endsAt: '11:30' }], THURSDAY, 30, TZ);
    expect(overlapping.map((s) => timeLabel(s.startsAt, TZ))).toEqual(['10:00 AM', '10:30 AM', '11:00 AM']);
  });

  it('works in India time whatever the server clock says', () => {
    expect(zonedInstant(THURSDAY, 18 * 60 + 30, TZ).toISOString()).toBe('2026-10-15T13:00:00.000Z');
    // 00:20 on Friday in India is still Thursday in UTC.
    expect(localDate(new Date('2026-10-15T18:50:00Z'), TZ)).toBe(FRIDAY);
    expect(localDate(new Date('2026-10-15T18:20:00Z'), TZ)).toBe(THURSDAY);
    expect(weekdayOf(THURSDAY)).toBe(4);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('picks the first free slot after the current offer that starts after the minimum notice', () => {
    const slots = daySlots(twoSessions, THURSDAY, 15, TZ);
    const at = (wall: string, extra: { taken?: number[]; after?: number; notice?: number } = {}) =>
      nextFreeSlot({ slots, takenTokens: extra.taken ?? [], afterToken: extra.after, now: ist(wall), minNoticeMinutes: extra.notice ?? 10 })?.token ?? null;
    expect(at('2026-10-15 08:00')).toBe(1);
    expect(at('2026-10-15 18:05')).toBe(18); // 18:15; 18:00 started and 18:10 is inside the notice
    expect(at('2026-10-15 18:05', { notice: 0 })).toBe(18);
    expect(at('2026-10-15 18:00', { notice: 0 })).toBe(17);
    expect(at('2026-10-15 18:05', { taken: [18, 19] })).toBe(20);
    expect(at('2026-10-15 08:00', { after: 21 })).toBe(22);
    expect(at('2026-10-15 19:50')).toBeNull();
  });

  it('writes dates and times the way the menu speaks them', () => {
    expect(slotLabel(ist('2026-10-15 18:30'), ist('2026-10-15 18:45'), TZ)).toBe('6:30 to 6:45 PM');
    expect(slotLabel(ist('2026-10-15 11:45'), ist('2026-10-15 12:00'), TZ)).toBe('11:45 AM to 12:00 PM');
    expect(dateLabel(THURSDAY)).toBe('Thursday, 15 October');
    expect(shortDateLabel(FRIDAY)).toBe('Fri 16 Oct');
    expect(spokenDay(THURSDAY, THURSDAY)).toBe('today, Thursday 15 October');
    expect(spokenDay(FRIDAY, THURSDAY)).toBe('tomorrow, Friday 16 October');
    expect(spokenDay(SATURDAY, THURSDAY)).toBe('on Saturday 17 October');
    expect(spokenName('Dr. Ramesh Kumar')).toBe('Doctor Ramesh Kumar');
    expect(spokenName('Dr Priya')).toBe('Doctor Priya');
  });
});

describe('booking engine', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await startTestDatabase();
  });
  afterAll(async () => {
    await t?.stop();
  });

  async function setup(options: Parameters<typeof createClinic>[1] = {}): Promise<{ clinic: TestClinic; business: BookingBusiness; doctor: Doctor; doctors: Doctor[] }> {
    const clinic = await createClinic(t.db, options);
    const business = (await getBookingBusiness(t.db, clinic.businessId))!;
    const doctors = await Promise.all(Object.values(clinic.doctors).map(async (id) => (await getDoctor(t.db, clinic.businessId, id))!));
    return { clinic, business, doctor: doctors[0], doctors };
  }
  const offer = async (s: Awaited<ReturnType<typeof setup>>, now: Date, after?: { date: string; token: number }, doctor = s.doctor) => {
    const o = await findNextOffer(t.db, { business: s.business, doctor, now, after });
    return o && { date: o.date, token: o.token, startsAt: o.startsAt };
  };
  const book = (s: Awaited<ReturnType<typeof setup>>, date: string, token: number, extra: { phone?: string; callSid?: string; now?: Date; doctor?: Doctor } = {}) =>
    bookSlot(t.db, {
      business: s.business,
      doctor: extra.doctor ?? s.doctor,
      date,
      token,
      phone: extra.phone ?? '+919800000001',
      channel: 'phone',
      language: 'en',
      callSid: extra.callSid,
      now: extra.now ?? ist('2026-10-15 09:00'),
    });

  it('offers the next free token, skipping booked ones and slots inside the notice period', async () => {
    const s = await setup();
    expect(await offer(s, ist('2026-10-15 18:05'))).toEqual({ date: THURSDAY, token: 18, startsAt: ist('2026-10-15 18:15') });
    await takeTokens(t.db, s.clinic, s.doctor.id, THURSDAY, [18, 19]);
    expect((await offer(s, ist('2026-10-15 18:05')))?.token).toBe(20);
    // "Next slot" moves on from the current offer.
    expect((await offer(s, ist('2026-10-15 18:05'), { date: THURSDAY, token: 20 }))?.token).toBe(21);
  });

  it('rolls into tomorrow after the last session, and offers nothing past the booking window', async () => {
    const s = await setup();
    expect(await offer(s, ist('2026-10-15 18:05'), { date: THURSDAY, token: 24 })).toMatchObject({ date: FRIDAY, token: 1, startsAt: ist('2026-10-16 10:00') });
    expect(await offer(s, ist('2026-10-15 19:55'))).toMatchObject({ date: FRIDAY, token: 1 });
    // booking_days = 2: today and tomorrow only.
    expect(await offer(s, ist('2026-10-15 18:05'), { date: FRIDAY, token: 24 })).toBeNull();
    await takeTokens(t.db, s.clinic, s.doctor.id, FRIDAY, Array.from({ length: 24 }, (_, i) => i + 1));
    expect(await offer(s, ist('2026-10-15 19:55'))).toBeNull();
  });

  it('skips Sundays, clinic closures and a doctor’s leave, but not another doctor’s leave', async () => {
    const s = await setup({
      settings: { booking_days: 5 }, // Thursday to Monday
      doctors: [
        { name: 'Dr. Ramesh', key: 1 },
        { name: 'Dr. Priya', key: 2 },
      ],
    });
    const [ramesh, priya] = s.doctors;
    await t.db.query(`INSERT INTO booking_closures (business_id, doctor_id, closed_on, reason) VALUES ($1, $2, $3, 'Leave')`, [s.clinic.businessId, ramesh.id, FRIDAY]);
    expect(await offer(s, ist('2026-10-15 19:55'), undefined, ramesh)).toMatchObject({ date: SATURDAY, token: 1 });
    expect(await offer(s, ist('2026-10-15 19:55'), undefined, priya)).toMatchObject({ date: FRIDAY, token: 1 });
    await t.db.query(`INSERT INTO booking_closures (business_id, closed_on, reason) VALUES ($1, $2, 'Holiday')`, [s.clinic.businessId, SATURDAY]);
    // Friday leave, Saturday holiday, Sunday no sessions: Ramesh's next day is Monday.
    expect(await offer(s, ist('2026-10-15 19:55'), undefined, ramesh)).toMatchObject({ date: '2026-10-19', token: 1 });
    expect(await book(s, FRIDAY, 3, { doctor: ramesh })).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('gives each doctor their own tokens', async () => {
    const s = await setup({ doctors: [{ name: 'Dr. A', key: 1 }, { name: 'Dr. B', key: 2, slotMinutes: 30, sessions: [['09:00', '12:00']] }] });
    const [a, b] = s.doctors;
    await takeTokens(t.db, s.clinic, a.id, THURSDAY, [1, 2, 3]);
    expect(await offer(s, ist('2026-10-15 08:00'), undefined, a)).toMatchObject({ token: 4, startsAt: ist('2026-10-15 10:45') });
    expect(await offer(s, ist('2026-10-15 08:00'), undefined, b)).toMatchObject({ token: 1, startsAt: ist('2026-10-15 09:00') });
    expect((await book(s, THURSDAY, 1, { doctor: b, now: ist('2026-10-15 08:00') })).ok).toBe(true);
  });

  it('books a token late in the evening on the right India date', async () => {
    const s = await setup();
    const late = ist('2026-10-15 23:50'); // 18:20 UTC, still Thursday on the server
    const next = await offer(s, late);
    expect(next).toMatchObject({ date: FRIDAY, token: 1 });
    const result = await book(s, FRIDAY, 1, { now: late });
    expect(result.ok && result.appointment).toMatchObject({ appt_date: FRIDAY, token: 1, starts_at: ist('2026-10-16 10:00'), ends_at: ist('2026-10-16 10:15') });
  });

  it('books a token once: a second booking of it is refused as taken', async () => {
    const s = await setup();
    const first = await book(s, THURSDAY, 19, { phone: '+919800000001' });
    expect(first).toMatchObject({ ok: true, repeated: false, appointment: { token: 19, phone: '+919800000001', channel: 'phone', status: 'booked' } });
    expect(await book(s, THURSDAY, 19, { phone: '+919800000002' })).toEqual({ ok: false, reason: 'taken' });
  });

  it('returns the same booking when a call’s request is repeated', async () => {
    const s = await setup();
    const first = await book(s, THURSDAY, 5, { callSid: 'exotel-call-0001' });
    const again = await book(s, THURSDAY, 6, { callSid: 'exotel-call-0001' });
    expect(again).toMatchObject({ ok: true, repeated: true, appointment: { token: 5 } });
    expect(first.ok && again.ok && first.appointment.id === again.appointment.id).toBe(true);
    expect((await t.db.query(`SELECT 1 FROM appointments WHERE business_id = $1`, [s.clinic.businessId])).rowCount).toBe(1);
  });

  it('holds the per-number daily limit, counting only live bookings', async () => {
    const s = await setup({ settings: { max_bookings_per_phone_per_day: 2 } });
    expect((await book(s, THURSDAY, 1)).ok).toBe(true);
    const second = await book(s, THURSDAY, 2);
    expect(second.ok).toBe(true);
    expect(await book(s, THURSDAY, 3)).toEqual({ ok: false, reason: 'phone_limit' });
    expect((await book(s, FRIDAY, 3)).ok).toBe(true); // a different day
    await t.db.query(`UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [second.ok && second.appointment.id]);
    expect((await book(s, THURSDAY, 3)).ok).toBe(true);
  });

  it('refuses a slot that has started, a token that does not exist, or a switched-off doctor', async () => {
    const s = await setup({ doctors: [{ name: 'Dr. On', key: 1 }, { name: 'Dr. Off', key: 2, active: false }] });
    expect(await book(s, THURSDAY, 13, { now: ist('2026-10-15 17:00') })).toEqual({ ok: false, reason: 'unavailable' });
    expect(await book(s, THURSDAY, 25)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await book(s, SUNDAY, 1)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await book(s, THURSDAY, 1, { doctor: s.doctors[1] })).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('skips blocked periods without renumbering the day’s tokens, for the clinic or one doctor', async () => {
    const s = await setup({ doctors: [{ name: 'Dr. Blocked', key: 1 }, { name: 'Dr. Free', key: 2 }] });
    const [blocked, free] = s.doctors;
    const block = (doctorId: string | null, start: string, end: string) =>
      t.db.query(`INSERT INTO booking_closures (business_id, doctor_id, closed_on, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)`, [s.clinic.businessId, doctorId, THURSDAY, start, end]);
    await block(blocked.id, '10:00', '10:30');
    expect(await offer(s, ist('2026-10-15 08:00'), undefined, blocked)).toEqual({ date: THURSDAY, token: 3, startsAt: ist('2026-10-15 10:30') });
    expect(await offer(s, ist('2026-10-15 08:00'), undefined, free)).toMatchObject({ token: 1 });
    expect(await book(s, THURSDAY, 2, { doctor: blocked, now: ist('2026-10-15 08:00') })).toEqual({ ok: false, reason: 'unavailable' });
    // A clinic-wide period blocks every doctor; one that only touches a slot's edge doesn't block it.
    await block(null, '10:45', '11:00');
    expect(await offer(s, ist('2026-10-15 08:00'), { date: THURSDAY, token: 3 }, free)).toMatchObject({ token: 5, startsAt: ist('2026-10-15 11:00') });
    expect((await book(s, THURSDAY, 4, { doctor: blocked, now: ist('2026-10-15 08:00') })).ok).toBe(false);
    expect((await book(s, THURSDAY, 3, { doctor: blocked, now: ist('2026-10-15 08:00') })).ok).toBe(true);
    expect((await book(s, THURSDAY, 5, { doctor: blocked, now: ist('2026-10-15 08:00') })).ok).toBe(true);
  });

  it('pre-books a token for staff without a number, which then counts as taken for everyone', async () => {
    const s = await setup();
    const staff = { type: 'clinic' as const, userId: null };
    const held = await bookSlot(t.db, {
      business: s.business,
      doctor: s.doctor,
      date: THURSDAY,
      token: 18,
      phone: null,
      channel: 'dashboard',
      language: 'en',
      now: ist('2026-10-15 09:00'),
      status: 'prebooked',
      patientName: 'Walk-in patient',
      actor: staff,
      checkPhoneLimit: false,
    });
    expect(held).toMatchObject({ ok: true, appointment: { token: 18, status: 'prebooked', phone: null, patient_name: 'Walk-in patient', channel: 'dashboard' } });
    expect(await book(s, THURSDAY, 18)).toEqual({ ok: false, reason: 'taken' });
    expect((await offer(s, ist('2026-10-15 18:05')))?.token).toBe(19);
    const history = await t.db.query(`SELECT event, actor, details FROM appointment_events WHERE appointment_id = $1`, [held.ok && held.appointment.id]);
    expect(history.rows).toEqual([{ event: 'created', actor: 'clinic', details: { status: 'prebooked', channel: 'dashboard' } }]);
  });

  it("doesn't hold staff to the per-number limit, but counts their bookings against a caller", async () => {
    const s = await setup({ settings: { max_bookings_per_phone_per_day: 1 } });
    const staffBooking = (token: number) =>
      bookSlot(t.db, { business: s.business, doctor: s.doctor, date: THURSDAY, token, phone: '+919800000055', channel: 'dashboard', language: 'en', now: ist('2026-10-15 09:00'), checkPhoneLimit: false });
    expect((await staffBooking(1)).ok).toBe(true);
    expect((await staffBooking(2)).ok).toBe(true);
    expect(await book(s, THURSDAY, 3, { phone: '+919800000055' })).toEqual({ ok: false, reason: 'phone_limit' });
  });

  it('reads the doctor again when booking, so one switched off after the offer is refused', async () => {
    const s = await setup();
    const stale = { ...s.doctor }; // as the call loaded it, before the change
    await t.db.query(`UPDATE doctors SET active = false WHERE id = $1`, [s.doctor.id]);
    expect(await book(s, THURSDAY, 1, { doctor: stale })).toEqual({ ok: false, reason: 'unavailable' });
  });

  it("holds a per-number lock from the daily-limit count until the booking's transaction ends (P2-3)", async () => {
    // PGlite runs one transaction at a time, so two calls from one number can't race here. In PostgreSQL both could
    // count below the limit and both book; this lock, held to the end of the transaction, makes them take turns.
    const s = await setup({ settings: { max_bookings_per_phone_per_day: 1 } });
    const phoneLocks = (q: { query: typeof t.db.query }) =>
      q.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND objsubid = 2`, [PHONE_LIMIT_LOCK]);
    const held = await t.db.transaction(async (tx) => {
      const result = await bookSlot(tx, { business: s.business, doctor: s.doctor, date: THURSDAY, token: 4, phone: '+919800000077', channel: 'phone', language: 'en', now: ist('2026-10-15 09:00') });
      expect(result.ok).toBe(true);
      return (await phoneLocks(tx)).rows[0].n;
    });
    expect(held).toBe(1);
    expect((await phoneLocks(t.db)).rows[0].n).toBe(0);
    // Staff on a dashboard aren't held to the limit, so they take no such lock.
    const staff = await t.db.transaction(async (tx) => {
      await bookSlot(tx, { business: s.business, doctor: s.doctor, date: THURSDAY, token: 5, phone: '+919800000077', channel: 'dashboard', language: 'en', now: ist('2026-10-15 09:00'), checkPhoneLimit: false });
      return (await phoneLocks(tx)).rows[0].n;
    });
    expect(staff).toBe(0);
    expect(await book(s, THURSDAY, 6, { phone: '+919800000077' })).toEqual({ ok: false, reason: 'phone_limit' });
  });

  it('lets exactly one of two simultaneous callers have a token', async () => {
    const s = await setup();
    const second = createDatabase(t.url, { maxConnections: 1 });
    try {
      const attempt = (db: typeof t.db, phone: string) =>
        db.transaction((tx) =>
          bookSlot(tx, { business: s.business, doctor: s.doctor, date: THURSDAY, token: 21, phone, channel: 'phone', language: 'en', now: ist('2026-10-15 09:00') }),
        );
      const results = await Promise.all([attempt(t.db, '+919800000011'), attempt(second, '+919800000012')]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'taken' }]);
    } finally {
      await second.close();
    }
  });
});
