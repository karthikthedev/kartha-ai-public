import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bookSlot, getBookingBusiness, getDoctor, PHONE_LIMIT_LOCK, type BookingBusiness, type BookResult, type Doctor } from '../src/server/booking/book.ts';
import { createDatabase, isPgError, one, type Database, type Queryable } from '../src/server/db/client.ts';
import { MIGRATION_LOCK_TIMEOUT, migrate } from '../src/server/db/migrate.ts';
import { isLocalHost, readDatabaseUrl } from '../src/server/db/target.ts';
import { createClinic, ist } from './helpers/booking.ts';

/**
 * Booking concurrency against a REAL PostgreSQL server. The normal tests run on PGlite, which executes one
 * transaction at a time, so they can show a lock is taken but not that two connections really take turns.
 *
 * Skipped unless KARTHA_REAL_PG_URL names a server on this computer (127.0.0.1, localhost, ::1): the test creates
 * its own throwaway database there, migrates it, and drops it at the end, so point it at a disposable server,
 * never one that holds data. It refuses any other host. Procedure: docs/TESTING.md > Real PostgreSQL.
 */
const SERVER = process.env.KARTHA_REAL_PG_URL;
const THURSDAY = '2026-10-15';
const NOW = ist('2026-10-15 09:00');

describe.skipIf(!SERVER)('booking against real PostgreSQL concurrency', () => {
  let admin: Database;
  let a: Database;
  let b: Database;
  let c: Database;
  let dbName: string;

  beforeAll(async () => {
    const target = readDatabaseUrl(SERVER!);
    if (!target || !isLocalHost(target.hostname)) throw new Error('KARTHA_REAL_PG_URL must name a PostgreSQL server on this computer.');
    admin = createDatabase(SERVER!, { maxConnections: 1 });
    dbName = `kartha_test_${randomBytes(4).toString('hex')}`;
    await admin.query(`CREATE DATABASE ${dbName}`);
    target.pathname = `/${dbName}`;
    [a, b, c] = [1, 2, 3].map(() => createDatabase(target.toString(), { maxConnections: 1 })) as [Database, Database, Database];
    await migrate(a);
  });
  afterAll(async () => {
    await Promise.all([a, b, c].map((db) => db?.close()));
    if (admin) await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
    await admin?.close();
  });

  type Clinic = { business: BookingBusiness; doctor: Doctor };
  const clinic = async (limit: number): Promise<Clinic> => {
    const made = await createClinic(a, { settings: { max_bookings_per_phone_per_day: limit } });
    return { business: (await getBookingBusiness(a, made.businessId))!, doctor: (await getDoctor(a, made.businessId, Object.values(made.doctors)[0]))! };
  };
  const book = (q: Queryable, s: Clinic, token: number, phone: string, callSid?: string) =>
    bookSlot(q, { business: s.business, doctor: s.doctor, date: THURSDAY, token, phone, channel: 'phone', language: 'en', callSid, now: NOW });
  const inTransaction = (db: Database, s: Clinic, token: number, phone: string, callSid?: string): Promise<BookResult> => db.transaction((tx) => book(tx, s, token, phone, callSid));
  const phoneNumber = (n: number) => `+9198000${String(n).padStart(5, '0')}`;
  const rowsFor = async (s: Clinic, phone: string) =>
    one(await a.query<{ n: number }>(`SELECT count(*)::int AS n FROM appointments WHERE business_id = $1 AND phone = $2 AND status <> 'cancelled'`, [s.business.id, phone])).n;

  it('makes a second booking from the same number wait for the first to commit, then refuses it', async () => {
    const s = await clinic(1);
    const phone = phoneNumber(1);
    let releaseFirst!: () => void;
    const held = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstHasBooked!: () => void;
    const firstBooked = new Promise<void>((resolve) => (firstHasBooked = resolve));
    const first = a.transaction(async (tx) => {
      const result = await book(tx, s, 1, phone);
      firstHasBooked();
      await held; // still uncommitted: the lock is held
      return result;
    });
    await firstBooked;
    let secondDone = false;
    const second = inTransaction(b, s, 2, phone).then((result) => ((secondDone = true), result));
    try {
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(secondDone, 'the second booking must wait for the first transaction').toBe(false);
      const waiting = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND objsubid = 2 AND NOT granted`, [PHONE_LIMIT_LOCK]);
      expect(waiting.rows[0].n).toBe(1);
    } finally {
      releaseFirst(); // always, so a failure here cannot leave a connection busy for the tests after it
    }
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toEqual({ ok: false, reason: 'phone_limit' });
    expect(await rowsFor(s, phone)).toBe(1);
  });

  it('does not hold up another number, nor the same number at another clinic', async () => {
    const s = await clinic(1);
    const other = await clinic(1);
    let releaseFirst!: () => void;
    const held = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstHasBooked!: () => void;
    const firstBooked = new Promise<void>((resolve) => (firstHasBooked = resolve));
    const first = a.transaction(async (tx) => {
      await book(tx, s, 1, phoneNumber(2));
      firstHasBooked();
      await held;
    });
    await firstBooked;
    const within = <T>(promise: Promise<T>) => Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('held up by an unrelated booking')), 5000))]);
    try {
      expect(await within(inTransaction(b, s, 2, phoneNumber(3)))).toMatchObject({ ok: true });
      expect(await within(inTransaction(c, other, 1, phoneNumber(2)))).toMatchObject({ ok: true });
    } finally {
      releaseFirst();
    }
    await first;
  });

  it('never lets two simultaneous bookings from one number both pass a limit of 1 (12 rounds, two connections)', async () => {
    const s = await clinic(1);
    // A day has 24 tokens: each round tries a morning and an evening one, and only one of them is ever taken.
    for (let round = 0; round < 12; round++) {
      const phone = phoneNumber(100 + round);
      const results = await Promise.all([inTransaction(a, s, round + 1, phone), inTransaction(b, s, round + 13, phone)]);
      expect(results.filter((r) => r.ok), `round ${round}`).toHaveLength(1);
      expect(await rowsFor(s, phone), `round ${round}`).toBe(1);
    }
  });

  it('gives up a migration that cannot get its table lock within the timeout, rolls it back, and lets the calls queued behind it go on', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-lock-'));
    await writeFile(join(dir, '0099_probe.sql'), 'ALTER TABLE call_sessions ADD COLUMN probe_column integer');
    let releaseHolder!: () => void;
    const held = new Promise<void>((resolve) => (releaseHolder = resolve));
    let holding!: () => void;
    const isHolding = new Promise<void>((resolve) => (holding = resolve));
    // A call step in the middle of its transaction: it has read call_sessions and not yet committed.
    const holder = b.transaction(async (tx) => {
      await tx.query('SELECT 1 FROM call_sessions LIMIT 1');
      holding();
      await held;
    });
    try {
      await isHolding;
      const started = Date.now();
      const migrating = migrate(a, dir).then(() => null, (error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 800));
      let queuedAt = 0;
      const queued = c.query('SELECT count(*) FROM call_sessions').then(() => (queuedAt = Date.now()));
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(queuedAt, 'a call query waits behind the migration that waits for the lock').toBe(0);
      const error = await migrating;
      const waited = Date.now() - started;
      expect(isPgError(error, '55P03'), String(error)).toBe(true); // lock_not_available
      expect(waited).toBeGreaterThanOrEqual(Number.parseInt(MIGRATION_LOCK_TIMEOUT) * 1000 - 300);
      expect(waited).toBeLessThan(5000); // under the 5 seconds Exotel gives a call step
      await queued;
      expect(queuedAt - started).toBeLessThan(5000);
      expect((await a.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'call_sessions' AND column_name = 'probe_column'`)).rowCount).toBe(0);
      expect((await a.query(`SELECT 1 FROM schema_migrations WHERE name = '0099_probe'`)).rowCount).toBe(0);
    } finally {
      releaseHolder();
      await holder;
    }
    expect((await migrate(a, dir)).applied).toEqual(['0099_probe']); // with the table free it goes through
    await rm(dir, { recursive: true, force: true });
  });

  it('gives exactly one of two simultaneous callers a token, the other "taken"', async () => {
    const s = await clinic(2);
    for (let token = 1; token <= 12; token++) {
      const results = await Promise.all([inTransaction(a, s, token, phoneNumber(200 + token)), inTransaction(b, s, token, phoneNumber(300 + token))]);
      expect(results.filter((r) => r.ok), `token ${token}`).toHaveLength(1);
      expect(results.filter((r) => !r.ok), `token ${token}`).toEqual([{ ok: false, reason: 'taken' }]);
    }
  });

  it('finds the first booking again when Exotel repeats a key press for the same call at the same moment', async () => {
    const s = await clinic(2);
    for (let round = 0; round < 12; round++) {
      const phone = phoneNumber(400 + round);
      const callSid = `call-${randomBytes(6).toString('hex')}`;
      const results = await Promise.all([inTransaction(a, s, round + 1, phone, callSid), inTransaction(b, s, round + 1, phone, callSid)]);
      expect(results.every((r) => r.ok), `round ${round}`).toBe(true);
      const ids = results.map((r) => (r.ok ? r.appointment.id : ''));
      expect(ids[0], `round ${round}`).toBe(ids[1]);
      expect(results.filter((r) => r.ok && r.repeated), `round ${round}`).toHaveLength(1);
      expect(await rowsFor(s, phone), `round ${round}`).toBe(1);
    }
  });
});
