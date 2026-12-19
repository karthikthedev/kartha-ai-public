import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  applyCheckedSetup,
  applyClinicSetup,
  closuresRemovedBy,
  ClosuresWouldBeRemoved,
  clinicSetupSchema,
  describeDoctor,
  describeRemovedClosure,
  parseDays,
  SetupChangedSinceCheck,
  setupImpact,
  setupProblems,
  type ClinicSetup,
} from '../src/server/booking/setup.ts';
import { doctorLockKey } from '../src/server/booking/book.ts';
import { one, type Queryable } from '../src/server/db/client.ts';
import { startTestDatabase, type TestDatabase } from './helpers/database.ts';

const example = JSON.parse(readFileSync(new URL('../scripts/clinic-setup.example.json', import.meta.url), 'utf8'));
const parse = (input: unknown) => clinicSetupSchema.safeParse(input);
const valid = (input: unknown): ClinicSetup => {
  const result = parse(input);
  if (!result.success) throw new Error(setupProblems(result.error).join('\n'));
  return result.data;
};

describe('clinic setup files', () => {
  it('reads days the way people write them', () => {
    expect(parseDays('mon-sat')).toEqual([1, 2, 3, 4, 5, 6]);
    expect(parseDays('Mon, Wed, Fri')).toEqual([1, 3, 5]);
    expect(parseDays('sat-mon')).toEqual([0, 1, 6]);
    expect(parseDays('daily')).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(parseDays('sunday')).toEqual([0]);
    expect(parseDays('funday')).toBeNull();
  });

  it('accepts the example file, filling in the defaults and normalising numbers', () => {
    const setup = valid({ ...example, exophone: '08047000000', bookingDays: undefined });
    expect(setup.exophone).toBe('+918047000000');
    expect(setup.bookingDays).toBe(2);
    expect(setup.doctors.map((d) => describeDoctor(d))).toEqual([
      'Mon-Sat 10:00-13:00, 17:00-20:00 (24 tokens a day)',
      'Mon, Wed, Fri 17:00-20:00 (18 tokens a day); Sat 10:00-13:00 (18 tokens a day)',
    ]);
  });

  it('explains what is wrong with a file', () => {
    const doctor = { key: 1, name: 'Dr. A', sessions: { 'mon-fri': ['10:00-13:00'] } };
    const problems = (input: Record<string, unknown>) => {
      const result = parse({ ...input, closures: input.closures ?? [] });
      return result.success ? [] : setupProblems(result.error);
    };
    expect(problems({ ...example, closures: undefined, receptionPhone: '12345' })).toEqual(['receptionPhone: receptionPhone must be an Indian number, e.g. +918047000000.']);
    expect(problems({ ...example, closures: undefined, doctors: [{ ...doctor, key: 9 }] })).toEqual(['doctors.0.key: Doctor keys are 1 to 8 (9 is reception).']);
    expect(problems({ ...example, closures: undefined, doctors: [doctor, { ...doctor, name: 'Dr. B' }] })).toEqual(['doctors.1.key: Key 1 is used by two doctors.']);
    expect(problems({ ...example, closures: undefined, doctors: [{ ...doctor, sessions: { funday: ['10:00-13:00'] } }] })[0]).toMatch(/funday.*isn't a day/);
    expect(problems({ ...example, closures: undefined, doctors: [{ ...doctor, sessions: { mon: ['13:00-10:00'] } }] })[0]).toMatch(/ends before it starts/);
    expect(problems({ ...example, closures: undefined, doctors: [{ ...doctor, sessions: { 'mon-fri': ['10:00-13:00'], wed: ['12:00-14:00'] } }] })[0]).toMatch(/overlapping sessions on wed/);
    expect(problems({ ...example, closures: undefined, doctors: [{ ...doctor, sessions: { mon: ['10am-1pm'] } }] })[0]).toMatch(/24-hour clock/);
    expect(problems({ ...example, doctors: [doctor], closures: [{ date: '2026-11-09', doctorKey: 2 }] })[0]).toMatch(/No doctor has key 2/);
  });
});

describe('applying a setup', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await startTestDatabase();
  });
  afterAll(async () => {
    await t?.stop();
  });

  const NOW = new Date('2026-10-15T06:00:00Z');
  const TODAY = '2026-10-15';
  const newClinic = async () =>
    one(await t.db.query<{ id: string }>(`INSERT INTO businesses (name, category, public_key) VALUES ('Setup clinic', 'clinic', $1) RETURNING id`, [`setup_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`])).id;
  const apply = (businessId: string, setup: ClinicSetup, options?: { replaceClosures?: boolean }) =>
    t.db.transaction((tx) => applyClinicSetup(tx, businessId, setup, TODAY, NOW, options));
  const doctorsOf = async (businessId: string) =>
    (await t.db.query(`SELECT name, menu_key, slot_minutes, active FROM doctors WHERE business_id = $1 ORDER BY name`, [businessId])).rows;

  it('saves the numbers, limits, doctors, sessions and closures, and switches booking on', async () => {
    const id = await newClinic();
    const { doctorIds } = await apply(id, valid(example));
    const business = one(await t.db.query(`SELECT exophone, reception_phone, booking_enabled, booking_days FROM businesses WHERE id = $1`, [id]));
    expect(business).toEqual({ exophone: '+918047000000', reception_phone: '+919800000000', booking_enabled: true, booking_days: 2 });
    expect(await doctorsOf(id)).toEqual([
      { name: 'Dr. Priya Rao', menu_key: 2, slot_minutes: 10, active: true },
      { name: 'Dr. Ramesh Kumar', menu_key: 1, slot_minutes: 15, active: true },
    ]);
    const sessions = await t.db.query(`SELECT count(*)::int AS n FROM booking_sessions WHERE doctor_id = $1`, [doctorIds[1]]);
    expect(sessions.rows[0].n).toBe(12); // two sessions, six days
    const closures = await t.db.query(`SELECT closed_on::text AS d, doctor_id FROM booking_closures WHERE business_id = $1 ORDER BY closed_on`, [id]);
    expect(closures.rows).toEqual([
      { d: '2026-11-09', doctor_id: null },
      { d: '2026-11-12', doctor_id: doctorIds[2] },
    ]);
    await t.db.query(`DELETE FROM businesses WHERE id = $1`, [id]); // frees the example's ExoPhone
  });

  it('keeps each doctor (and their appointments) when keys, hours or the list change', async () => {
    const id = await newClinic();
    const first = await apply(id, valid({ ...example, exophone: '+918047000101' }));
    const rameshId = first.doctorIds[1];
    await t.db.query(
      `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel) VALUES ($1, $2, '2026-10-16', 1, now(), now() + interval '15 minutes', '+919800000001', 'phone')`,
      [id, rameshId],
    );
    // Swap the keys, change Ramesh's hours, drop Priya and add a new doctor; and remove the first file's closures.
    const second = await apply(
      id,
      valid({
        ...example,
        exophone: '+918047000101',
        doctors: [
          { key: 2, name: 'Dr. Ramesh Kumar', slotMinutes: 20, sessions: { 'mon-fri': ['09:00-12:00'] } },
          { key: 1, name: 'Dr. Anil Shetty', sessions: { sat: ['10:00-12:00'] } },
        ],
        closures: [],
      }),
      { replaceClosures: true },
    );
    expect(second.doctorIds[2]).toBe(rameshId);
    expect(await doctorsOf(id)).toEqual([
      { name: 'Dr. Anil Shetty', menu_key: 1, slot_minutes: 15, active: true },
      { name: 'Dr. Priya Rao', menu_key: 2, slot_minutes: 10, active: false },
      { name: 'Dr. Ramesh Kumar', menu_key: 2, slot_minutes: 20, active: true },
    ]);
    const hours = await t.db.query(`SELECT DISTINCT starts_at::text AS s FROM booking_sessions WHERE doctor_id = $1`, [rameshId]);
    expect(hours.rows).toEqual([{ s: '09:00:00' }]);
    expect((await t.db.query(`SELECT 1 FROM appointments WHERE doctor_id = $1`, [rameshId])).rowCount).toBe(1);
    expect((await t.db.query(`SELECT 1 FROM booking_closures WHERE business_id = $1`, [id])).rowCount).toBe(0);
  });

  it('reports upcoming bookings a setup would move, or keep on a closed day or with a doctor switched off', async () => {
    const id = await newClinic();
    const { doctorIds } = await apply(id, valid({ ...example, exophone: '+918047000103', closures: [] }));
    // Ramesh: Mon-Sat 10:00-13:00 and 17:00-20:00, 15-minute tokens. Token 2 on Friday 16 October is 10:15.
    const book = (doctorId: string, date: string, token: number, startsAt: string, minutes: number) =>
      t.db.query(
        `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz + make_interval(mins => $6), '+919800000001', 'phone')`,
        [id, doctorId, date, token, startsAt, minutes],
      );
    await book(doctorIds[1], '2026-10-16', 2, '2026-10-16T10:15:00+05:30', 15);
    await book(doctorIds[2], '2026-10-19', 1, '2026-10-19T17:00:00+05:30', 10); // Priya's first token on a Monday evening
    const unchanged = await setupImpact(t.db, id, valid({ ...example, exophone: '+918047000103', closures: [] }), NOW);
    expect(unchanged).toEqual({ moved: [], kept: [] });

    const earlier = valid({
      ...example,
      exophone: '+918047000103',
      doctors: [{ key: 1, name: 'Dr. Ramesh Kumar', sessions: { 'mon-sat': ['09:00-13:00'] } }],
      closures: [{ date: '2026-10-16', reason: 'Holiday' }],
    });
    const impact = await setupImpact(t.db, id, earlier, NOW);
    expect(impact.moved.map((m) => [m.appointment.date, m.appointment.token, m.newTime?.startsAt.toISOString()])).toEqual([['2026-10-16', 2, '2026-10-16T03:45:00.000Z']]);
    expect(impact.kept.map((k) => k.why)).toEqual(['Dr. Priya Rao would be switched off', '2026-10-16 would be closed']);
  });

  it('leaves closures before today alone', async () => {
    const id = await newClinic();
    await t.db.query(`INSERT INTO booking_closures (business_id, closed_on, reason) VALUES ($1, '2026-10-01', 'Past holiday')`, [id]);
    await apply(id, valid({ ...example, exophone: '+918047000102', closures: [{ date: '2026-10-02', reason: 'Too late to add' }] }));
    const closures = await t.db.query(`SELECT closed_on::text AS d FROM booking_closures WHERE business_id = $1`, [id]);
    expect(closures.rows).toEqual([{ d: '2026-10-01' }]);
  });

  // Booking-flow audit B7: re-running the script for a live clinic deleted the holidays and blocked
  // times the clinic had added in its dashboard, without showing them, and so reopened those days.
  describe('closures the clinic added in its dashboard', () => {
    const closuresOf = async (businessId: string) =>
      (
        await t.db.query(
          `SELECT c.closed_on::text AS d, d.name AS doctor, c.starts_at::text AS starts_at, c.reason
             FROM booking_closures c LEFT JOIN doctors d ON d.id = c.doctor_id
            WHERE c.business_id = $1 ORDER BY c.closed_on, c.starts_at NULLS FIRST`,
          [businessId],
        )
      ).rows;
    /** A clinic set up from the example, plus a holiday and a blocked hour added in its dashboard. */
    const clinicWithDashboardClosures = async (exophone: string) => {
      const id = await newClinic();
      const { doctorIds } = await apply(id, valid({ ...example, exophone }));
      const owner = one(
        await t.db.query<{ id: string }>(`INSERT INTO users (email, password_hash, name) VALUES ($1, 'not-a-real-hash', 'Setup owner') RETURNING id`, [
          `setup-${Math.random().toString(36).slice(2, 10)}@example.test`,
        ]),
      ).id;
      await t.db.query(`INSERT INTO booking_closures (business_id, closed_on, reason, created_by) VALUES ($1, '2026-10-20', 'Diwali', $2)`, [id, owner]);
      await t.db.query(
        `INSERT INTO booking_closures (business_id, doctor_id, closed_on, starts_at, ends_at, reason, created_by) VALUES ($1, $2, '2026-10-21', '10:00', '11:00', 'Meeting', $3)`,
        [id, doctorIds[1], owner],
      );
      return { id, doctorIds };
    };

    it('refuses to remove them unless told to, saving nothing, and lists them for the check', async () => {
      const { id } = await clinicWithDashboardClosures('+918047000104');
      const before = await closuresOf(id);
      expect(before).toHaveLength(4);
      // The same file again, with one setting changed: the file knows nothing of the dashboard's closures.
      const again = valid({ ...example, exophone: '+918047000104', bookingDays: 3 });

      const removed = await closuresRemovedBy(t.db, id, again, TODAY);
      expect(removed).toEqual([
        { date: '2026-10-20', doctor: null, period: null, reason: 'Diwali', addedInDashboard: true },
        { date: '2026-10-21', doctor: 'Dr. Ramesh Kumar', period: '10:00-11:00', reason: 'Meeting', addedInDashboard: true },
      ]);
      expect(removed.map(describeRemovedClosure)).toEqual([
        '2026-10-20, whole clinic: Diwali (added in a dashboard)',
        '2026-10-21 10:00-11:00, Dr. Ramesh Kumar: Meeting (added in a dashboard)',
      ]);

      const refused = await apply(id, again).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ClosuresWouldBeRemoved);
      expect((refused as ClosuresWouldBeRemoved).closures).toEqual(removed);
      expect(await closuresOf(id)).toEqual(before);
      expect(one(await t.db.query(`SELECT booking_days FROM businesses WHERE id = $1`, [id])).booking_days).toBe(2);

      await apply(id, again, { replaceClosures: true });
      expect(await closuresOf(id)).toEqual([
        { d: '2026-11-09', doctor: null, starts_at: null, reason: 'Clinic holiday' },
        { d: '2026-11-12', doctor: 'Dr. Priya Rao', starts_at: null, reason: 'Doctor on leave' },
      ]);
      expect(one(await t.db.query(`SELECT booking_days FROM businesses WHERE id = $1`, [id])).booking_days).toBe(3);
    });

    it('keeps the ones the file also lists, matching doctors by name when their keys change', async () => {
      const { id } = await clinicWithDashboardClosures('+918047000105');
      // The file now lists the dashboard's holiday, and Priya (key 1 now) keeps her leave on the 12th.
      const withThem = valid({
        ...example,
        exophone: '+918047000105',
        doctors: [
          { ...example.doctors[1], key: 1 },
          { ...example.doctors[0], key: 2 },
        ],
        closures: [
          { date: '2026-10-20', reason: 'Diwali' },
          { date: '2026-11-09', reason: 'Clinic holiday' },
          { date: '2026-11-12', doctorKey: 1, reason: 'Doctor on leave' },
        ],
      });
      // Only the blocked hour is missing: a file has whole days only.
      expect((await closuresRemovedBy(t.db, id, withThem, TODAY)).map((c) => [c.date, c.period])).toEqual([['2026-10-21', '10:00-11:00']]);
      await expect(apply(id, withThem)).rejects.toBeInstanceOf(ClosuresWouldBeRemoved);

      // Re-running a file that lists every upcoming closure needs no flag.
      const all = valid({ ...example, exophone: '+918047000105' });
      await apply(id, all, { replaceClosures: true });
      expect(await closuresRemovedBy(t.db, id, all, TODAY)).toEqual([]);
      await apply(id, all);
      expect((await closuresOf(id)).map((c) => c.d)).toEqual(['2026-11-09', '2026-11-12']);
    });

    it('saves a checked setup only while its check still holds, so nothing added since is removed or overruled', async () => {
      const { id, doctorIds } = await clinicWithDashboardClosures('+918047000107');
      const file = valid({ ...example, exophone: '+918047000107', bookingDays: 3 });
      const bookingDays = async () => one(await t.db.query(`SELECT booking_days FROM businesses WHERE id = $1`, [id])).booking_days;

      // The operator checks (two dashboard closures listed) and agrees to remove them; meanwhile the
      // clinic closes another day in its dashboard. That one was never shown, so nothing is saved.
      const checked = await closuresRemovedBy(t.db, id, file, TODAY);
      expect(checked).toHaveLength(2);
      await t.db.query(`INSERT INTO booking_closures (business_id, closed_on, reason) VALUES ($1, '2026-10-22', 'Added after the check')`, [id]);
      await expect(applyCheckedSetup(t.db, id, file, { removing: checked, keepBookings: false }, 'Asia/Kolkata', NOW)).rejects.toBeInstanceOf(SetupChangedSinceCheck);
      expect(await closuresOf(id)).toHaveLength(5);
      expect(await bookingDays()).toBe(2);

      // Checked again, all three are listed and removed.
      const again = await closuresRemovedBy(t.db, id, file, TODAY);
      expect(again.map((c) => c.date)).toEqual(['2026-10-20', '2026-10-21', '2026-10-22']);
      await applyCheckedSetup(t.db, id, file, { removing: again, keepBookings: false }, 'Asia/Kolkata', NOW);
      expect((await closuresOf(id)).map((c) => c.d)).toEqual(['2026-11-09', '2026-11-12']);
      expect(await bookingDays()).toBe(3);

      // A file closing Friday 16 October is checked while that day has no bookings; then a caller books it.
      const closingFriday = valid({ ...file, closures: [...example.closures, { date: '2026-10-16', reason: 'Closed' }] });
      expect((await setupImpact(t.db, id, closingFriday, NOW)).kept).toEqual([]);
      await t.db.query(
        `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel)
         VALUES ($1, $2, '2026-10-16', 2, '2026-10-16T10:15:00+05:30', '2026-10-16T10:30:00+05:30', '+919800000001', 'phone')`,
        [id, doctorIds[1]],
      );
      await expect(applyCheckedSetup(t.db, id, closingFriday, { removing: [], keepBookings: false }, 'Asia/Kolkata', NOW)).rejects.toBeInstanceOf(SetupChangedSinceCheck);
      expect((await closuresOf(id)).map((c) => c.d)).toEqual(['2026-11-09', '2026-11-12']);
      // With --keep-bookings the booking stays booked and the day closes.
      await applyCheckedSetup(t.db, id, closingFriday, { removing: [], keepBookings: true }, 'Asia/Kolkata', NOW);
      expect((await closuresOf(id)).map((c) => c.d)).toEqual(['2026-10-16', '2026-11-09', '2026-11-12']);
      expect((await t.db.query(`SELECT status FROM appointments WHERE business_id = $1`, [id])).rows).toEqual([{ status: 'booked' }]);
    });

    it("takes every existing doctor's booking lock, exclusively and in id order, before changing anything", async () => {
      const { id, doctorIds } = await clinicWithDashboardClosures('+918047000106');
      const statements: string[] = [];
      await t.db.transaction((tx) => {
        const recorded: Queryable = {
          query: ((text: string, values?: unknown[]) => {
            statements.push(/pg_advisory/.test(text) ? `${text.trim()} ${JSON.stringify(values)}` : text.trim());
            return tx.query(text, values);
          }) as Queryable['query'],
        };
        return applyClinicSetup(recorded, id, valid({ ...example, exophone: '+918047000106' }), TODAY, NOW, { replaceClosures: true });
      });
      const firstWrite = statements.findIndex((s) => /^(INSERT|UPDATE|DELETE)\b/i.test(s));
      const locks = statements.slice(0, firstWrite).filter((s) => /pg_advisory/.test(s));
      expect(locks).toHaveLength(2);
      expect(locks.every((s) => s.startsWith('SELECT pg_advisory_xact_lock($1::bigint)'))).toBe(true); // exclusive, never _shared
      const ids = Object.values(doctorIds).sort();
      expect(locks.map((s) => JSON.parse(s.slice(s.indexOf('['))) as string[])).toEqual(ids.map((doctorId) => [doctorLockKey(doctorId)]));
    });
  });
});
