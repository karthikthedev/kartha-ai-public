import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, isPgError, one, pgErrorCodes, type Queryable } from '../src/server/db/client.ts';
import { MIGRATION_LOCK_TIMEOUT, migrate, migrationArgsProblem, migrationTargetProblem, pendingMigrations } from '../src/server/db/migrate.ts';
import { AUDIT_ACTIONS } from '../src/shared/domain.ts';
import { startTestDatabase, type TestDatabase } from './helpers/database.ts';

let t: TestDatabase;
beforeAll(async () => {
  t = await startTestDatabase();
});
afterAll(async () => {
  await t?.stop();
});

async function createBusiness(name: string): Promise<string> {
  const key = `test_${Math.random().toString(36).slice(2).padEnd(16, 'x')}`;
  const row = one(
    await t.db.query<{ id: string }>(
      `INSERT INTO businesses (name, category, public_key) VALUES ($1, 'clinic', $2) RETURNING id`,
      [name, key],
    ),
  );
  return row.id;
}

async function createConversation(businessId: string): Promise<string> {
  const row = one(
    await t.db.query<{ id: string }>(
      `INSERT INTO conversations (business_id, visitor_token_hash, ai_mode) VALUES ($1, 'hash', 'mock') RETURNING id`,
      [businessId],
    ),
  );
  return row.id;
}

async function expectPgError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(isPgError(error, code), `expected Postgres error ${code}, got ${String(error)}`).toBe(true);
}

describe('npm run db:migrate target guard (P0-4)', () => {
  const neon = 'postgres://user:pw@ep-example-123.ap-southeast-1.aws.neon.tech/neondb';

  it('allows a local database with no flags', () => {
    for (const host of ['127.0.0.1:54329', 'localhost', '[::1]:5432']) {
      expect(migrationTargetProblem(`postgres://postgres:postgres@${host}/postgres`, [])).toBeNull();
    }
  });

  it('refuses a hosted database without --allow-remote, or without --expect-host naming that same host', () => {
    expect(migrationTargetProblem(neon, [])).toContain('not a local database');
    expect(migrationTargetProblem(neon, ['--allow-remote'])).toContain('--expect-host');
    expect(migrationTargetProblem(neon, ['--allow-remote', '--expect-host=ep-other-456.ap-southeast-1.aws.neon.tech'])).toContain('Nothing was changed');
    expect(migrationTargetProblem(neon, ['--expect-host=ep-example-123.ap-southeast-1.aws.neon.tech'])).toContain('not a local database');
    // A look-alike name is still another host.
    expect(migrationTargetProblem('postgres://u:p@localhost.evil.example/db', [])).toContain('not a local database');
  });

  it('refuses a URL it cannot read without quoting it, since Node would print the password', () => {
    const problem = migrationTargetProblem('postgres://user:SECRETPW#x@@host/db', ['--allow-remote', '--expect-host=host']);
    expect(problem).toContain('not a valid URL');
    expect(problem).not.toContain('SECRETPW');
  });

  it('accepts a hosted database only with both flags naming its host, written with = or a space', () => {
    expect(migrationTargetProblem(neon, ['--allow-remote', '--expect-host=ep-example-123.ap-southeast-1.aws.neon.tech'])).toBeNull();
    expect(migrationTargetProblem(neon, ['--dry-run', '--allow-remote', '--expect-host', 'ep-example-123.ap-southeast-1.aws.neon.tech'])).toBeNull();
    expect(migrationTargetProblem(neon, ['--allow-remote', '--expect-host', 'ep-other-456.ap-southeast-1.aws.neon.tech'])).toContain('Nothing was changed');
    expect(migrationTargetProblem(neon, ['--allow-remote', '--expect-host'])).toContain('--expect-host');
  });

  it('reads the host pg will really connect to, so ?host= cannot make a hosted database look local', () => {
    expect(migrationTargetProblem('postgres://u:pw@127.0.0.1:5432/db?host=prod.example.test', [])).toContain('prod.example.test');
    expect(migrationTargetProblem('postgres://u:pw@localhost/db?host=prod.example.test&sslmode=require', ['--allow-remote', '--expect-host', 'localhost'])).toContain('prod.example.test');
    expect(migrationTargetProblem('postgres://u:pw@db.example.test/db?host=127.0.0.1', [])).toBeNull(); // really local
  });

  it('refuses an argument it does not know, so a mistyped --dry-run cannot apply anything', () => {
    expect(migrationArgsProblem([])).toBeNull();
    expect(migrationArgsProblem(['--dry-run', '--allow-remote', '--expect-host', 'h'])).toBeNull();
    expect(migrationArgsProblem(['--expect-host=h', '--dry-run'])).toBeNull();
    for (const typo of ['--dryrun', '--dry-ru', '-n', 'production', '--allow_remote']) expect(migrationArgsProblem([typo]), typo).toContain('Unknown argument');
  });

  it('lists pending migrations without changing anything, even on an empty database', async () => {
    const empty = await startTestDatabase({ migrations: false });
    try {
      const { pending, alreadyApplied } = await pendingMigrations(empty.db);
      expect(alreadyApplied).toEqual([]);
      expect(pending[0]).toBe('0001_initial');
      expect((await empty.db.query(`SELECT to_regclass('schema_migrations') AS t`)).rows[0].t).toBeNull();
    } finally {
      await empty.stop();
    }
    expect(await pendingMigrations(t.db)).toEqual({ pending: [], alreadyApplied: (await migrate(t.db)).alreadyApplied });
  });

  it('runs each migration with a lock timeout, so it never holds up live calls waiting for a table lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-lock-timeout-'));
    await writeFile(join(dir, '0001_probe.sql'), `CREATE TABLE probe AS SELECT current_setting('lock_timeout') AS value`);
    const probe = await startTestDatabase({ migrations: dir });
    try {
      expect((await probe.db.query(`SELECT value FROM probe`)).rows[0].value).toBe(MIGRATION_LOCK_TIMEOUT);
    } finally {
      await probe.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('migrations', () => {
  it('are recorded and not re-applied', async () => {
    const again = await migrate(t.db);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toEqual(['0001_initial', '0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard', '0005_voice_audio', '0006_sms_messages', '0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys']);
  });
});

/** Every row of every table except the migration log, keyed by table, in a stable order. */
async function snapshot(db: Queryable) {
  const tables = await db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'schema_migrations' ORDER BY table_name`,
  );
  const out: Record<string, unknown[]> = {};
  for (const { table_name } of tables.rows) out[table_name] = (await db.query(`SELECT * FROM ${table_name} ORDER BY 1`)).rows;
  return out;
}

/**
 * A clinic's row without the column 0010 adds (businesses.booking_sms_enabled), once it is checked to be
 * off, as 0010 leaves every existing clinic: the rest must be exactly as it was.
 */
function clinicBefore0010(row: any) {
  const { booking_sms_enabled, ...rest } = row;
  expect(booking_sms_enabled, 'businesses.booking_sms_enabled').toBe(false);
  return rest;
}

/**
 * A call's state without the column 0014 adds (call_sessions.wrong_keys), once it is checked to be 0, as 0014 leaves
 * every call already under way: the rest must be exactly as it was.
 */
function callBefore0014(row: any) {
  const { wrong_keys, ...rest } = row;
  expect(wrong_keys, 'call_sessions.wrong_keys').toBe(0);
  return rest;
}

/**
 * A call's state without the column 0013 adds (call_sessions.choosing_doctor), once it is checked to be false, as
 * 0013 leaves every call already under way, nor 0014's, which runs after it: the rest must be exactly as it was.
 */
function callBefore0013(row: any) {
  const { choosing_doctor, ...rest } = callBefore0014(row);
  expect(choosing_doctor, 'call_sessions.choosing_doctor').toBe(false);
  return rest;
}

/**
 * A call's state without the columns 0012 adds (call_sessions.menu_steps and unanswered_menus), once they are
 * checked to be NULL and 0, as 0012 leaves every call already under way, nor 0013's, which runs after it: the rest
 * must be exactly as it was.
 */
function callBefore0012(row: any) {
  const { menu_steps, unanswered_menus, ...rest } = callBefore0013(row);
  expect(menu_steps, 'call_sessions.menu_steps').toBeNull();
  expect(unanswered_menus, 'call_sessions.unanswered_menus').toBe(0);
  return rest;
}

/**
 * A call's state without the column 0011 adds (call_sessions.reception_attempts), once it is checked to be 0,
 * as 0011 leaves every call already under way, nor 0012's, which runs after it: the rest must be exactly as it was.
 */
function callBefore0011(row: any) {
  const { reception_attempts, ...rest } = callBefore0012(row);
  expect(reception_attempts, 'call_sessions.reception_attempts').toBe(0);
  return rest;
}

describe('upgrading an existing database', () => {
  it('adds the later migrations to a database that has only 0001, leaving every existing row as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0001-only-'));
    await copyFile(new URL('../db/migrations/0001_initial.sql', import.meta.url), join(dir, '0001_initial.sql'));
    const old = await startTestDatabase({ migrations: dir });
    try {
      // A clinic with an owner, a session, information, a conversation with messages and a lead.
      const userId = one(await old.db.query<{ id: string }>(`INSERT INTO users (email, password_hash, name) VALUES ('owner@clinic.test', 'scrypt$x', 'Owner') RETURNING id`)).id;
      const businessId = one(
        await old.db.query<{ id: string }>(`INSERT INTO businesses (name, category, public_key, chat_enabled) VALUES ('Clinic', 'clinic', 'pk_0123456789abcdef', true) RETURNING id`),
      ).id;
      await old.db.query(`INSERT INTO memberships (business_id, user_id) VALUES ($1, $2)`, [businessId, userId]);
      await old.db.query(`INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, 'session-hash', now() + interval '30 days')`, [userId]);
      await old.db.query(`INSERT INTO knowledge_items (business_id, kind, title, content, status, approved_at) VALUES ($1, 'hours', 'Hours', 'Mon-Sat', 'approved', now())`, [businessId]);
      const conversationId = one(
        await old.db.query<{ id: string }>(`INSERT INTO conversations (business_id, visitor_token_hash, ai_mode) VALUES ($1, 'visitor', 'claude') RETURNING id`, [businessId]),
      ).id;
      await old.db.query(`INSERT INTO messages (business_id, conversation_id, seq, role, kind, content, display_text) VALUES ($1, $2, 1, 'user', 'customer', '[{"type":"text","text":"Hi"}]', 'Hi')`, [businessId, conversationId]);
      await old.db.query(
        `INSERT INTO leads (business_id, conversation_id, customer_name, phone, request_type, urgency) VALUES ($1, $2, 'Asha', '+919876543210', 'appointment', 'normal')`,
        [businessId, conversationId],
      );
      await old.db.query(`INSERT INTO auth_attempts (email_hash, ip_hash, succeeded) VALUES ('e', 'i', true)`);
      await old.db.query(`INSERT INTO rate_limits (bucket, window_start, hits) VALUES ('chat-day:x', now(), 3)`);
      const before = await snapshot(old.db);

      const result = await migrate(old.db);
      expect(result).toEqual({ applied: ['0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard', '0005_voice_audio', '0006_sms_messages', '0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys'], alreadyApplied: ['0001_initial'] });

      const after = await snapshot(old.db);
      // Columns added by later migrations, with the value every existing row must get.
      const added: Record<string, Record<string, unknown>> = {
        users: { phone: null, phone_verified_at: null },
        businesses: {
          booking_enabled: false,
          booking_days: 2,
          min_notice_minutes: 10,
          max_bookings_per_phone_per_day: 2,
          exophone: null,
          reception_phone: null,
          voice_clips_ready: false,
          contact_phone: null,
          contact_email: null,
          deactivated_at: null,
          deactivation_reason: null,
          booking_sms_enabled: false,
        },
      };
      for (const table of Object.keys(before)) {
        const rows = after[table].map((row: any) => {
          const rest = { ...row };
          for (const [column, value] of Object.entries(added[table] ?? {})) {
            expect(rest[column], `${table}.${column}`).toEqual(value);
            delete rest[column];
          }
          return rest;
        });
        expect(rows, table).toEqual(before[table]);
      }
      const newTables = [
        'password_reset_tokens',
        'otp_challenges',
        'account_recoveries',
        'account_events',
        'doctors',
        'booking_sessions',
        'booking_closures',
        'appointments',
        'call_sessions',
        'platform_admins',
        'clinic_invites',
        'appointment_events',
        'audit_events',
        'voice_audio',
      ];
      for (const table of newTables) expect(after[table], table).toEqual([]);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('sets up an empty database, and two migrators running at once apply each migration once', async () => {
    const fresh = await startTestDatabase({ migrations: false });
    const second = createDatabase(fresh.url, { maxConnections: 1 });
    try {
      const [a, b] = await Promise.all([migrate(fresh.db), migrate(second)]);
      const all = ['0001_initial', '0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard', '0005_voice_audio', '0006_sms_messages', '0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys'];
      expect([...a.applied, ...b.applied].sort()).toEqual(all);
      const log = await fresh.db.query(`SELECT name FROM schema_migrations ORDER BY name`);
      expect(log.rows.map((r) => r.name)).toEqual(all);
    } finally {
      await second.close();
      await fresh.stop();
    }
  });
});

describe('account recovery data rules', () => {
  const user = async (email: string) =>
    one(await t.db.query<{ id: string }>(`INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Owner') RETURNING id`, [email])).id;

  it('stores only verified Indian mobile numbers on owner accounts', async () => {
    await expectPgError(
      t.db.query(`INSERT INTO users (email, password_hash, name, phone) VALUES ('unverified@example.com', 'x', 'Owner', '+919800000001')`),
      pgErrorCodes.checkViolation,
    );
    await expectPgError(
      t.db.query(`INSERT INTO users (email, password_hash, name, phone, phone_verified_at) VALUES ('landline@example.com', 'x', 'Owner', '+912222223333', now())`),
      pgErrorCodes.checkViolation,
    );
  });

  it('ties a phone-verification code to its owner, and an email-lookup code to no one', async () => {
    const id = await user('codes@example.com');
    const insert = (purpose: string, userId: string | null) =>
      t.db.query(
        `INSERT INTO otp_challenges (purpose, phone, user_id, code_hash, created_at, expires_at) VALUES ($1, '+919800000002', $2, 'h', now(), now() + interval '10 minutes')`,
        [purpose, userId],
      );
    await expectPgError(insert('verify_phone', null), pgErrorCodes.checkViolation);
    await expectPgError(insert('recover_email', id), pgErrorCodes.checkViolation);
    await insert('verify_phone', id);
    await insert('recover_email', null);
  });

  it('allows only one open recovery per account, always with a waiting period', async () => {
    const id = await user('recovering@example.com');
    const start = (email: string, hours: number) =>
      t.db.query(
        `INSERT INTO account_recoveries (user_id, new_email, evidence, operator, created_at, not_before) VALUES ($1, $2, 'Checked documents', 'Op', now(), now() + $3::int * interval '1 hour')`,
        [id, email, hours],
      );
    await expectPgError(start('no-wait@example.com', 0), pgErrorCodes.checkViolation);
    await start('new-one@example.com', 72);
    await expectPgError(start('new-two@example.com', 72), pgErrorCodes.uniqueViolation);
  });

  it('removes recovery data with the account', async () => {
    const id = await user('deleted@example.com');
    await t.db.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, created_at, expires_at) VALUES ($1, 'hash-of-deleted', now(), now() + interval '30 minutes')`,
      [id],
    );
    await t.db.query(`INSERT INTO account_events (user_id, event, actor) VALUES ($1, 'password_reset', 'public')`, [id]);
    await t.db.query(`DELETE FROM users WHERE id = $1`, [id]);
    expect((await t.db.query(`SELECT 1 FROM password_reset_tokens WHERE user_id = $1`, [id])).rowCount).toBe(0);
    expect((await t.db.query(`SELECT 1 FROM account_events WHERE user_id = $1`, [id])).rowCount).toBe(0);
  });
});

describe('tenant isolation constraints', () => {
  it('rejects a message whose business does not own the conversation', async () => {
    const a = await createBusiness('Business A');
    const b = await createBusiness('Business B');
    const conversationOfA = await createConversation(a);
    await expectPgError(
      t.db.query(
        `INSERT INTO messages (business_id, conversation_id, seq, role, kind, content) VALUES ($1, $2, 1, 'user', 'customer', '[]')`,
        [b, conversationOfA],
      ),
      pgErrorCodes.foreignKeyViolation,
    );
  });

  it('rejects a lead whose business does not own the conversation', async () => {
    const a = await createBusiness('Business A2');
    const b = await createBusiness('Business B2');
    const conversationOfA = await createConversation(a);
    await expectPgError(
      t.db.query(
        `INSERT INTO leads (business_id, conversation_id, customer_name, phone, request_type, urgency)
         VALUES ($1, $2, 'Asha', '+919876543210', 'callback', 'normal')`,
        [b, conversationOfA],
      ),
      pgErrorCodes.foreignKeyViolation,
    );
  });

  it('cascades deletes from a business to all of its data', async () => {
    const a = await createBusiness('Business to delete');
    const conversation = await createConversation(a);
    await t.db.query(
      `INSERT INTO messages (business_id, conversation_id, seq, role, kind, content) VALUES ($1, $2, 1, 'user', 'customer', '[]')`,
      [a, conversation],
    );
    await t.db.query('DELETE FROM businesses WHERE id = $1', [a]);
    const left = await t.db.query('SELECT 1 FROM messages WHERE conversation_id = $1', [conversation]);
    expect(left.rowCount).toBe(0);
  });
});

describe('data rules', () => {
  it('requires approved knowledge to record when it was approved', async () => {
    const a = await createBusiness('Rules');
    await expectPgError(
      t.db.query(
        `INSERT INTO knowledge_items (business_id, kind, title, content, status) VALUES ($1, 'hours', 'Hours', 'Mon-Sat', 'approved')`,
        [a],
      ),
      pgErrorCodes.checkViolation,
    );
  });

  it('only accepts lower-case user emails', async () => {
    await expectPgError(
      t.db.query(`INSERT INTO users (email, password_hash, name) VALUES ('Owner@Example.com', 'x', 'Owner')`),
      pgErrorCodes.checkViolation,
    );
  });

  it('stores API message content byte-for-byte (key order preserved for thinking-block replay)', async () => {
    const a = await createBusiness('Json');
    const conversation = await createConversation(a);
    const content = JSON.stringify([
      { type: 'thinking', thinking: '', signature: 'sig==' },
      { type: 'tool_use', id: 'toolu_1', name: 'save_enquiry', input: { phone: '+91 98765 43210', customer_name: 'Asha', a: 1 } },
      { type: 'text', text: 'Thank you, Asha! ₹500 “quoted”' },
    ]);
    await t.db.query(
      `INSERT INTO messages (business_id, conversation_id, seq, role, kind, content) VALUES ($1, $2, 1, 'assistant', 'assistant', $3)`,
      [a, conversation, content],
    );
    const row = one(await t.db.query<{ content: unknown }>('SELECT content FROM messages WHERE conversation_id = $1', [conversation]));
    expect(JSON.stringify(row.content)).toBe(content);
  });
});

describe('token booking data rules', () => {
  const doctor = async (businessId: string, menuKey = 1, active = true) =>
    one(
      await t.db.query<{ id: string }>(
        `INSERT INTO doctors (business_id, name, menu_key, active) VALUES ($1, 'Dr. Test', $2, $3) RETURNING id`,
        [businessId, menuKey, active],
      ),
    ).id;
  const book = (businessId: string, doctorId: string, token: number, extra: { status?: string; callSid?: string; date?: string } = {}) =>
    t.db.query<{ id: string }>(
      `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, status, cancelled_at, call_sid)
       VALUES ($1, $2, $3, $4, '2026-10-15T12:30:00Z', '2026-10-15T12:45:00Z', '+919800000001', 'phone', $5, $6, $7) RETURNING id`,
      [businessId, doctorId, extra.date ?? '2026-10-15', token, extra.status ?? 'booked', extra.status === 'cancelled' ? new Date() : null, extra.callSid ?? null],
    );

  it("allows one live booking per token for each doctor's day, and frees a token when it is cancelled", async () => {
    const clinic = await createBusiness('Two doctors');
    const ramesh = await doctor(clinic, 1);
    const priya = await doctor(clinic, 2);
    await book(clinic, ramesh, 21);
    await expectPgError(book(clinic, ramesh, 21), pgErrorCodes.uniqueViolation);
    // The same token number belongs to each doctor separately, and to each day.
    await book(clinic, priya, 21);
    await book(clinic, ramesh, 21, { date: '2026-10-16' });
    // A cancelled token can be booked again.
    const other = await createBusiness('Cancel and rebook');
    const doc = await doctor(other);
    const first = one(await book(other, doc, 5)).id;
    await t.db.query(`UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [first]);
    await book(other, doc, 5);
    await book(other, doc, 6, { status: 'cancelled' });
    await book(other, doc, 6);
  });

  it('books at most once per phone call', async () => {
    const clinic = await createBusiness('One call');
    const doc = await doctor(clinic);
    await book(clinic, doc, 1, { callSid: 'call-sid-0001' });
    await expectPgError(book(clinic, doc, 2, { callSid: 'call-sid-0001' }), pgErrorCodes.uniqueViolation);
  });

  it('switches booking on only with an ExoPhone and a reception number, both in +91 form, and gives each ExoPhone to one clinic', async () => {
    const a = await createBusiness('Numbers A');
    const b = await createBusiness('Numbers B');
    await expectPgError(t.db.query(`UPDATE businesses SET booking_enabled = true WHERE id = $1`, [a]), pgErrorCodes.checkViolation);
    await expectPgError(t.db.query(`UPDATE businesses SET exophone = '08047000000' WHERE id = $1`, [a]), pgErrorCodes.checkViolation);
    // Exotel's Connect applet dials the reception number as stored, so only E.164 Indian numbers fit.
    for (const reception of ['09800000009', '9800000009', '+91 98000 00009', '+12025550123', '']) {
      await expectPgError(t.db.query(`UPDATE businesses SET reception_phone = $2 WHERE id = $1`, [a, reception]), pgErrorCodes.checkViolation);
    }
    await t.db.query(`UPDATE businesses SET exophone = '+918047000001', reception_phone = '+919800000009', booking_enabled = true WHERE id = $1`, [a]);
    await expectPgError(t.db.query(`UPDATE businesses SET reception_phone = NULL WHERE id = $1`, [a]), pgErrorCodes.checkViolation);
    await expectPgError(t.db.query(`UPDATE businesses SET exophone = '+918047000001' WHERE id = $1`, [b]), pgErrorCodes.uniqueViolation);
  });

  it('keeps each keypad key for one active doctor, and reserves 9 for reception', async () => {
    const clinic = await createBusiness('Keys');
    await doctor(clinic, 1);
    await expectPgError(doctor(clinic, 1), pgErrorCodes.uniqueViolation);
    await doctor(clinic, 1, false); // a switched-off doctor no longer holds the key
    await expectPgError(doctor(clinic, 9), pgErrorCodes.checkViolation);
  });

  it("rejects sessions and appointments that point at another clinic's doctor", async () => {
    const a = await createBusiness('Isolation A');
    const b = await createBusiness('Isolation B');
    const doctorOfA = await doctor(a);
    await expectPgError(
      t.db.query(`INSERT INTO booking_sessions (business_id, doctor_id, weekday, starts_at, ends_at) VALUES ($1, $2, 1, '10:00', '13:00')`, [b, doctorOfA]),
      pgErrorCodes.foreignKeyViolation,
    );
    await expectPgError(book(b, doctorOfA, 1), pgErrorCodes.foreignKeyViolation);
    await expectPgError(
      t.db.query(`INSERT INTO booking_closures (business_id, doctor_id, closed_on) VALUES ($1, $2, '2026-10-20')`, [b, doctorOfA]),
      pgErrorCodes.foreignKeyViolation,
    );
  });

  it('records one clinic closure and one leave per doctor per day', async () => {
    const clinic = await createBusiness('Closures');
    const doc = await doctor(clinic);
    const close = (doctorId: string | null) =>
      t.db.query(`INSERT INTO booking_closures (business_id, doctor_id, closed_on) VALUES ($1, $2, '2026-10-20')`, [clinic, doctorId]);
    await close(null);
    await expectPgError(close(null), pgErrorCodes.uniqueViolation);
    await close(doc);
    await expectPgError(close(doc), pgErrorCodes.uniqueViolation);
  });

  it('keeps a doctor who has appointments, and removes everything with the clinic', async () => {
    const clinic = await createBusiness('Delete clinic');
    const doc = await doctor(clinic);
    await t.db.query(`INSERT INTO booking_sessions (business_id, doctor_id, weekday, starts_at, ends_at) VALUES ($1, $2, 1, '10:00', '13:00')`, [clinic, doc]);
    const appointment = one(await book(clinic, doc, 1)).id;
    await t.db.query(
      `INSERT INTO call_sessions (call_sid, business_id, caller_phone, doctor_id, appointment_id) VALUES ('call-sid-delete', $1, '+919800000001', $2, $3)`,
      [clinic, doc, appointment],
    );
    await expectPgError(t.db.query(`DELETE FROM doctors WHERE id = $1`, [doc]), pgErrorCodes.foreignKeyViolation);
    await t.db.query(`DELETE FROM businesses WHERE id = $1`, [clinic]);
    for (const table of ['doctors', 'booking_sessions', 'appointments', 'call_sessions']) {
      expect((await t.db.query(`SELECT 1 FROM ${table} WHERE business_id = $1`, [clinic])).rowCount, table).toBe(0);
    }
  });
});

describe('clinic dashboard data rules (0004)', () => {
  const doctor = async (businessId: string) =>
    one(await t.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Dashboard', 1) RETURNING id`, [businessId])).id;
  const insert = (
    businessId: string,
    doctorId: string,
    token: number,
    extra: { status?: string; phone?: string | null; channel?: string; cancelledBy?: string | null; cancelReason?: string | null } = {},
  ) =>
    t.db.query<{ id: string }>(
      `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, status, cancelled_at, cancelled_by, cancel_reason)
       VALUES ($1, $2, '2026-10-20', $3, '2026-10-20T04:30:00Z', '2026-10-20T04:45:00Z', $4, $5, $6, $7, $8, $9) RETURNING id`,
      [
        businessId,
        doctorId,
        token,
        extra.phone === undefined ? '+919800000001' : extra.phone,
        extra.channel ?? 'dashboard',
        extra.status ?? 'booked',
        extra.status === 'cancelled' ? new Date() : null,
        extra.cancelledBy ?? null,
        extra.cancelReason ?? null,
      ],
    );
  const user = async (email: string) => one(await t.db.query<{ id: string }>(`INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'User') RETURNING id`, [email])).id;

  it('lets a pre-booking hold a token exactly like a booking, until it is cancelled', async () => {
    const clinic = await createBusiness('Pre-booking');
    const doc = await doctor(clinic);
    const held = one(await insert(clinic, doc, 3, { status: 'prebooked' })).id;
    await expectPgError(insert(clinic, doc, 3), pgErrorCodes.uniqueViolation);
    await expectPgError(insert(clinic, doc, 4, { status: 'held' }), pgErrorCodes.checkViolation);
    await t.db.query(`UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [held]);
    await insert(clinic, doc, 3);
  });

  it('allows a booking without a phone number only when staff made it', async () => {
    const clinic = await createBusiness('No phone');
    const doc = await doctor(clinic);
    await insert(clinic, doc, 1, { phone: null, channel: 'dashboard' });
    await insert(clinic, doc, 2, { phone: null, channel: 'admin' });
    await insert(clinic, doc, 3, { phone: null, channel: 'walk_in' });
    await expectPgError(insert(clinic, doc, 4, { phone: null, channel: 'phone' }), pgErrorCodes.checkViolation);
    await expectPgError(insert(clinic, doc, 5, { phone: null, channel: 'whatsapp' }), pgErrorCodes.checkViolation);
    await expectPgError(insert(clinic, doc, 6, { channel: 'fax' }), pgErrorCodes.checkViolation);
  });

  it('records who cancelled and why only on a cancelled booking', async () => {
    const clinic = await createBusiness('Cancellations');
    const doc = await doctor(clinic);
    const staff = await user('cancelling-staff@example.com');
    await insert(clinic, doc, 1, { status: 'cancelled', cancelledBy: staff, cancelReason: 'Patient called' });
    await expectPgError(insert(clinic, doc, 2, { cancelledBy: staff }), pgErrorCodes.checkViolation);
    await expectPgError(insert(clinic, doc, 3, { cancelReason: 'Not cancelled' }), pgErrorCodes.checkViolation);
  });

  it("keeps each booking's history with its own clinic, and removes it with the clinic", async () => {
    const a = await createBusiness('History A');
    const b = await createBusiness('History B');
    const appointment = one(await insert(a, await doctor(a), 1)).id;
    const event = (businessId: string, actor = 'clinic') =>
      t.db.query(`INSERT INTO appointment_events (business_id, appointment_id, event, actor) VALUES ($1, $2, 'created', $3)`, [businessId, appointment, actor]);
    await event(a);
    await expectPgError(event(b), pgErrorCodes.foreignKeyViolation);
    await expectPgError(event(a, 'robot'), pgErrorCodes.checkViolation);
    await t.db.query(`DELETE FROM businesses WHERE id = $1`, [a]);
    expect((await t.db.query(`SELECT 1 FROM appointment_events WHERE appointment_id = $1`, [appointment])).rowCount).toBe(0);
  });

  it('closes a day once per clinic or doctor, but allows several blocked periods, each with a start before its end', async () => {
    const clinic = await createBusiness('Blocked periods');
    const doc = await doctor(clinic);
    const close = (doctorId: string | null, start: string | null, end: string | null) =>
      t.db.query(`INSERT INTO booking_closures (business_id, doctor_id, closed_on, starts_at, ends_at) VALUES ($1, $2, '2026-10-21', $3, $4)`, [clinic, doctorId, start, end]);
    await close(doc, '11:00', '12:00');
    await close(doc, '12:00', '12:30');
    await close(doc, '11:00', '12:00'); // a repeated period does no harm
    await close(doc, null, null);
    await expectPgError(close(doc, null, null), pgErrorCodes.uniqueViolation);
    await expectPgError(close(doc, '11:00', null), pgErrorCodes.checkViolation);
    await expectPgError(close(doc, '12:00', '11:00'), pgErrorCodes.checkViolation);
  });

  it('checks clinic contact details, and keeps a deactivation reason only while deactivated', async () => {
    const clinic = await createBusiness('Contact');
    await t.db.query(`UPDATE businesses SET contact_phone = '+918041234567', contact_email = 'front-desk@clinic.example' WHERE id = $1`, [clinic]);
    await expectPgError(t.db.query(`UPDATE businesses SET contact_phone = '080 4123 4567' WHERE id = $1`, [clinic]), pgErrorCodes.checkViolation);
    await expectPgError(t.db.query(`UPDATE businesses SET contact_email = 'Front@Clinic.example' WHERE id = $1`, [clinic]), pgErrorCodes.checkViolation);
    await expectPgError(t.db.query(`UPDATE businesses SET deactivation_reason = 'Unpaid' WHERE id = $1`, [clinic]), pgErrorCodes.checkViolation);
    await t.db.query(`UPDATE businesses SET deactivated_at = now(), deactivation_reason = 'Unpaid' WHERE id = $1`, [clinic]);
  });

  it('keeps admin access as a row per user that goes with the user, and records grants in the account history', async () => {
    const admin = await user('kartha-admin@example.com');
    await t.db.query(`INSERT INTO platform_admins (user_id, granted_by) VALUES ($1, 'Operator')`, [admin]);
    await expectPgError(t.db.query(`INSERT INTO platform_admins (user_id, granted_by) VALUES ($1, 'Again')`, [admin]), pgErrorCodes.uniqueViolation);
    await expectPgError(t.db.query(`INSERT INTO platform_admins (user_id, granted_by) VALUES ($1, '')`, [await user('no-operator@example.com')]), pgErrorCodes.checkViolation);
    await t.db.query(`INSERT INTO account_events (user_id, event, actor) VALUES ($1, 'admin_granted', 'operator')`, [admin]);
    await t.db.query(`DELETE FROM users WHERE id = $1`, [admin]);
    expect((await t.db.query(`SELECT 1 FROM platform_admins WHERE user_id = $1`, [admin])).rowCount).toBe(0);
  });

  it('allows one usable invitation per clinic and email, stored only by its hash', async () => {
    const clinic = await createBusiness('Invites');
    const invite = (hash: string, email = 'owner@invited.example') =>
      t.db.query<{ id: string }>(`INSERT INTO clinic_invites (business_id, email, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '7 days') RETURNING id`, [
        clinic,
        email,
        hash,
      ]);
    const first = one(await invite('hash-1')).id;
    await expectPgError(invite('hash-2'), pgErrorCodes.uniqueViolation);
    await expectPgError(invite('hash-1', 'other@invited.example'), pgErrorCodes.uniqueViolation);
    await expectPgError(invite('hash-3', 'Owner@Invited.example'), pgErrorCodes.checkViolation);
    await t.db.query(`UPDATE clinic_invites SET revoked_at = now() WHERE id = $1`, [first]);
    const second = one(await invite('hash-2')).id;
    await expectPgError(t.db.query(`UPDATE clinic_invites SET accepted_at = now(), revoked_at = now() WHERE id = $1`, [second]), pgErrorCodes.checkViolation);
  });

  it('adds 0004 to a database with phone bookings, leaving every booking, closure and call as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0003-'));
    for (const file of ['0001_initial.sql', '0002_account_recovery.sql', '0003_token_booking.sql']) {
      await copyFile(new URL(`../db/migrations/${file}`, import.meta.url), join(dir, file));
    }
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled) VALUES ('Booked clinic', 'clinic', 'pk_booked_0123456789', '+918047000777', '+919800000777', true) RETURNING id`,
        ),
      ).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Before', 1) RETURNING id`, [clinic])).id;
      await old.db.query(`INSERT INTO booking_sessions (business_id, doctor_id, weekday, starts_at, ends_at) VALUES ($1, $2, 2, '10:00', '13:00')`, [clinic, doc]);
      await old.db.query(`INSERT INTO booking_closures (business_id, doctor_id, closed_on, reason) VALUES ($1, $2, '2026-10-27', 'Leave')`, [clinic, doc]);
      const appointment = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, call_sid)
           VALUES ($1, $2, '2026-10-20', 4, '2026-10-20T05:15:00Z', '2026-10-20T05:30:00Z', '+919845012345', 'phone', 'call-sid-before') RETURNING id`,
          [clinic, doc],
        ),
      ).id;
      await old.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, doctor_id, appointment_id) VALUES ('call-sid-before', $1, '+919845012345', $2, $3)`, [
        clinic,
        doc,
        appointment,
      ]);
      const before = await snapshot(old.db);

      expect(await migrate(old.db)).toEqual({ applied: ['0004_clinic_dashboard', '0005_voice_audio', '0006_sms_messages', '0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys'], alreadyApplied: ['0001_initial', '0002_account_recovery', '0003_token_booking'] });
      const after = await snapshot(old.db);
      const added: Record<string, Record<string, unknown>> = {
        businesses: { contact_phone: null, contact_email: null, deactivated_at: null, deactivation_reason: null, booking_sms_enabled: false },
        appointments: { created_by: null, cancelled_by: null, cancel_reason: null },
        booking_closures: { starts_at: null, ends_at: null, created_by: null, created_at: expect.any(Date) },
        call_sessions: { retry: null, reception_attempts: 0, menu_steps: null, unanswered_menus: 0, choosing_doctor: false, wrong_keys: 0 }, // 0005 and 0011-0014, which run next

      };
      for (const table of Object.keys(before)) {
        const rows = after[table].map((row: any) => {
          const rest = { ...row };
          for (const [column, value] of Object.entries(added[table] ?? {})) {
            expect(rest[column], `${table}.${column}`).toEqual(value);
            delete rest[column];
          }
          return rest;
        });
        expect(rows, table).toEqual(before[table]);
      }
      // The phone booking still holds its token.
      await expectPgError(
        old.db.query(
          `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, channel, status) VALUES ($1, $2, '2026-10-20', 4, '2026-10-20T05:15:00Z', '2026-10-20T05:30:00Z', 'dashboard', 'prebooked')`,
          [clinic, doc],
        ),
        pgErrorCodes.uniqueViolation,
      );
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Kannada and Hindi audio data rules (0005)', () => {
  const header = Buffer.alloc(44); // the smallest WAV file: a header and no samples

  it('takes only HMAC-shaped keys and WAV-sized audio, refuses another clinic id, and goes with its clinic', async () => {
    const clinic = await createBusiness('Voice clinic');
    const insert = (key: string, audio = header, businessId = clinic) =>
      t.db.query(`INSERT INTO voice_audio (key, business_id, audio) VALUES ($1, $2, $3)`, [key, businessId, audio]);
    await insert('a'.repeat(64));
    await expectPgError(insert('a'.repeat(64)), pgErrorCodes.uniqueViolation);
    // The key is also a URL path segment: only 64 lower-case hex characters.
    for (const key of ['A'.repeat(64), 'b'.repeat(63), 'c'.repeat(65), `${'d'.repeat(61)}../`, `${'e'.repeat(60)}.wav`]) {
      await expectPgError(insert(key), pgErrorCodes.checkViolation);
    }
    await expectPgError(insert('f'.repeat(64), Buffer.alloc(43)), pgErrorCodes.checkViolation);
    await expectPgError(insert('f'.repeat(64), Buffer.alloc(5 * 1024 * 1024 + 1)), pgErrorCodes.checkViolation);
    await expectPgError(insert('f'.repeat(64), header, '00000000-0000-4000-8000-000000000000'), pgErrorCodes.foreignKeyViolation);
    const kept = await t.db.query<{ created_at: Date; last_used_at: Date }>(`SELECT created_at, last_used_at FROM voice_audio WHERE key = $1`, ['a'.repeat(64)]);
    expect(kept.rows[0].created_at).toBeInstanceOf(Date);
    expect(kept.rows[0].last_used_at).toEqual(kept.rows[0].created_at);

    await t.db.query(`DELETE FROM businesses WHERE id = $1`, [clinic]);
    expect((await t.db.query(`SELECT 1 FROM voice_audio WHERE business_id = $1`, [clinic])).rowCount).toBe(0);
  });

  it('records why a menu plays again only as wrong_key or no_key', async () => {
    const clinic = await createBusiness('Retry clinic');
    const call = (sid: string, retry: string | null) =>
      t.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, retry) VALUES ($1, $2, '+919845012345', $3)`, [sid, clinic, retry]);
    await call('retry-call-none', null);
    await call('retry-call-wrong', 'wrong_key');
    await call('retry-call-nokey', 'no_key');
    await expectPgError(call('retry-call-other', 'timeout'), pgErrorCodes.checkViolation);
  });

  it('adds 0005 to a database at 0004, leaving every clinic, booking and call as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0004-'));
    for (const file of ['0001_initial.sql', '0002_account_recovery.sql', '0003_token_booking.sql', '0004_clinic_dashboard.sql']) {
      await copyFile(new URL(`../db/migrations/${file}`, import.meta.url), join(dir, file));
    }
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled, voice_clips_ready) VALUES ('Live clinic', 'clinic', 'pk_live_0123456789ab', '+918047000888', '+919800000888', true, false) RETURNING id`,
        ),
      ).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Before', 1) RETURNING id`, [clinic])).id;
      await old.db.query(`INSERT INTO booking_sessions (business_id, doctor_id, weekday, starts_at, ends_at) VALUES ($1, $2, 2, '10:00', '13:00')`, [clinic, doc]);
      const appointment = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, language, call_sid)
           VALUES ($1, $2, '2026-10-20', 4, '2026-10-20T05:15:00Z', '2026-10-20T05:30:00Z', '+919845012345', 'phone', 'kn', 'call-sid-0004') RETURNING id`,
          [clinic, doc],
        ),
      ).id;
      await old.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, language, doctor_id, appointment_id) VALUES ('call-sid-0004', $1, '+919845012345', 'kn', $2, $3)`, [
        clinic,
        doc,
        appointment,
      ]);
      const before = await snapshot(old.db);

      expect(await migrate(old.db)).toEqual({
        applied: ['0005_voice_audio', '0006_sms_messages', '0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys'],
        alreadyApplied: ['0001_initial', '0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard'],
      });
      const after = await snapshot(old.db);
      // 0005 adds a table and call_sessions.retry (NULL for calls already under way), 0010, which runs later,
      // booking SMS off for every clinic, and 0011 no reception attempts for those calls; every other value,
      // voice_clips_ready included, is exactly as it was.
      for (const table of Object.keys(before)) {
        const rows = after[table].map((row: any) => {
          if (table === 'businesses') return clinicBefore0010(row);
          if (table !== 'call_sessions') return row;
          const { retry, ...rest } = callBefore0011(row);
          expect(retry, 'call_sessions.retry').toBeNull();
          return rest;
        });
        expect(rows, table).toEqual(before[table]);
      }
      expect(after.call_sessions).toHaveLength(1);
      expect(Object.keys(after).filter((table) => !(table in before))).toEqual(['sms_messages', 'voice_audio']); // sms_messages: 0006
      expect(after.voice_audio).toEqual([]);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('SMS delivery records (0006)', () => {
  async function bookedAppointment(name: string) {
    const clinic = await createBusiness(name);
    const doc = one(await t.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Record', 1) RETURNING id`, [clinic])).id;
    const appointment = one(
      await t.db.query<{ id: string }>(
        `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel)
         VALUES ($1, $2, '2026-11-20', 3, '2026-11-20T05:00:00Z', '2026-11-20T05:15:00Z', '+919845012345', 'phone') RETURNING id`,
        [clinic, doc],
      ),
    ).id;
    return { clinic, appointment };
  }
  const insert = (businessId: string, appointmentId: string | null, columns: Record<string, unknown> = {}) => {
    const all: Record<string, unknown> = { business_id: businessId, appointment_id: appointmentId, kind: 'booking_confirmation', to_phone: '+919845012345', provider: 'exotel', send_by: new Date(Date.now() + 25 * 60_000), ...columns };
    const names = Object.keys(all);
    return t.db.query<{ id: string }>(`INSERT INTO sms_messages (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(all));
  };

  it("keeps one SMS of each kind per booking, one row per provider id, and refuses another clinic's booking", async () => {
    const a = await bookedAppointment('SMS clinic A');
    const b = await bookedAppointment('SMS clinic B');
    await insert(a.clinic, a.appointment);
    await expectPgError(insert(a.clinic, a.appointment), pgErrorCodes.uniqueViolation);
    await insert(a.clinic, a.appointment, { kind: 'booking_reminder' });
    await expectPgError(insert(a.clinic, a.appointment, { kind: 'booking_followup' }), pgErrorCodes.checkViolation);
    // A row can't name one clinic and another clinic's booking.
    await expectPgError(insert(a.clinic, b.appointment), pgErrorCodes.foreignKeyViolation);
    await insert(b.clinic, b.appointment, { status: 'accepted', provider_ref: 'sid-shared', sent_at: new Date() });
    await expectPgError(insert(a.clinic, null, { status: 'accepted', provider_ref: 'sid-shared', sent_at: new Date() }), pgErrorCodes.uniqueViolation);
    await insert(a.clinic, null, { provider: 'mock', status: 'accepted', provider_ref: 'sid-shared', sent_at: new Date() });
    await expectPgError(insert(a.clinic, null, { provider: 'twilio' }), pgErrorCodes.checkViolation);
  });

  it('ties each status to its timestamps and provider id', async () => {
    const { clinic } = await bookedAppointment('SMS status clinic');
    const now = new Date();
    for (const columns of [
      { status: 'accepted' }, // accepted needs the provider's id
      { status: 'retry' }, // retry needs its next attempt time
      { status: 'sending', next_attempt_at: now },
      { status: 'delivered', provider_ref: 'sid-d1' }, // delivered needs delivered_at
      { status: 'failed' }, // failed needs failed_at
      { status: 'sending', failed_at: now },
      { status: 'queued' },
      { attempts: 0 },
      { error: 'x'.repeat(101) },
      { to_phone: '12345' },
    ]) {
      await expectPgError(insert(clinic, null, columns), pgErrorCodes.checkViolation);
    }
    await insert(clinic, null, { status: 'retry', next_attempt_at: now, error: 'http_429' });
    await insert(clinic, null, { status: 'delivered', provider_ref: 'sid-d2', delivered_at: now, provider_status: 'DELIVERED_TO_HANDSET', provider_code: 20005 });
    await insert(clinic, null, { status: 'failed', failed_at: now, error: 'timeout' });
  });

  it("goes with its booking and its clinic", async () => {
    const { clinic, appointment } = await bookedAppointment('SMS cascade clinic');
    await insert(clinic, appointment);
    await t.db.query(`DELETE FROM businesses WHERE id = $1`, [clinic]);
    expect((await t.db.query(`SELECT 1 FROM sms_messages WHERE business_id = $1`, [clinic])).rowCount).toBe(0);
  });

  it('adds 0006 to a database at 0005, leaving every row as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0005-'));
    for (const file of ['0001_initial.sql', '0002_account_recovery.sql', '0003_token_booking.sql', '0004_clinic_dashboard.sql', '0005_voice_audio.sql']) {
      await copyFile(new URL(`../db/migrations/${file}`, import.meta.url), join(dir, file));
    }
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(await old.db.query<{ id: string }>(`INSERT INTO businesses (name, category, public_key) VALUES ('Before SMS', 'clinic', 'pk_live_0006before00') RETURNING id`)).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Before', 1) RETURNING id`, [clinic])).id;
      await old.db.query(
        `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, confirmation_started_at, sms_status, sms_ref)
         VALUES ($1, $2, '2026-11-20', 4, '2026-11-20T05:15:00Z', '2026-11-20T05:30:00Z', '+919845012345', 'phone', now(), 'accepted', 'sid-before')`,
        [clinic, doc],
      );
      const before = (await old.db.query(`SELECT * FROM appointments ORDER BY id`)).rows;
      expect((await migrate(old.db)).applied).toEqual(['0006_sms_messages', '0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys']);
      expect((await old.db.query(`SELECT * FROM appointments ORDER BY id`)).rows).toEqual(before);
      // Earlier confirmations get no rows: their record stays on the booking (sms_status, sms_ref).
      expect((await old.db.query(`SELECT count(*)::int AS n FROM sms_messages`)).rows[0].n).toBe(0);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('SMS only after the call (0007)', () => {
  const insert = (businessId: string, columns: Record<string, unknown> = {}) => {
    const all: Record<string, unknown> = { business_id: businessId, appointment_id: null, kind: 'booking_confirmation', to_phone: '+919845012345', provider: 'exotel', send_by: new Date(Date.now() + 25 * 60_000), ...columns };
    const names = Object.keys(all);
    return t.db.query<{ id: string }>(`INSERT INTO sms_messages (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(all));
  };

  it('keeps a confirmation waiting, never tried, until the end of its call is recorded', async () => {
    const clinic = await createBusiness('After-call clinic');
    const now = new Date();
    const call = { call_sid: 'CA0007aftercall0001' };
    const waiting = { ...call, status: 'waiting', attempts: 0, next_check_at: now };
    const ended = { call_ended_at: now, call_end_via: 'scheduled', call_status: 'completed', call_end_time: '2026-12-02 18:07:00' };
    for (const columns of [
      { status: 'waiting', attempts: 0, next_check_at: now }, // waiting names its call
      { ...waiting, attempts: 1 }, // and has had no attempt
      { ...waiting, next_check_at: null }, // and has a time for its next check
      { status: 'sending', next_check_at: now }, // only a waiting message is checked
      { ...call }, // sending before the end of its call was recorded
      { ...call, status: 'accepted', provider_ref: 'sid-0007-a', sent_at: now }, // accepted likewise
      { ...call, status: 'retry', next_attempt_at: now }, // and retry
      { ...call, call_ended_at: now }, // the end of a call says which check found it
      { ...call, ...ended, call_end_via: 'timer' }, // one of the three checks: never a timer
      { attempts: 0 }, // no attempt: only a message that waited for its call…
      { ...call, ...ended, status: 'failed', failed_at: now, attempts: 0 }, // …and never saw it end
      { ...call, call_sid: 'CA-0007' },
      { call_check_error: 'x'.repeat(61) },
      { call_checks: -1 },
    ]) {
      await expectPgError(insert(clinic, columns), pgErrorCodes.checkViolation);
    }
    await insert(clinic, waiting);
    await insert(clinic, { ...call, ...ended }); // sending, once the end of the call was recorded
    await insert(clinic, { ...call, ...ended, status: 'accepted', provider_ref: 'sid-0007-b', sent_at: now });
    await insert(clinic, { ...call, status: 'failed', failed_at: now, attempts: 0, error: 'call_end_unverified' }); // never confirmed: never sent
    await insert(clinic, { status: 'accepted', provider_ref: 'sid-0007-c', sent_at: now }); // a message for no call, as before 0007
  });

  it('adds 0007 to a database at 0006, leaving every message as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0006-'));
    for (const file of ['0001_initial.sql', '0002_account_recovery.sql', '0003_token_booking.sql', '0004_clinic_dashboard.sql', '0005_voice_audio.sql', '0006_sms_messages.sql']) {
      await copyFile(new URL(`../db/migrations/${file}`, import.meta.url), join(dir, file));
    }
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(await old.db.query<{ id: string }>(`INSERT INTO businesses (name, category, public_key) VALUES ('Before after-call', 'clinic', 'pk_live_0007before00') RETURNING id`)).id;
      await old.db.query(
        `INSERT INTO sms_messages (business_id, kind, to_phone, provider, status, provider_ref, sent_at) VALUES ($1, 'booking_confirmation', '+919845012345', 'exotel', 'accepted', 'sid-0007-before', now())`,
        [clinic],
      );
      await old.db.query(
        `INSERT INTO sms_messages (business_id, kind, to_phone, provider, status, attempts, next_attempt_at, error) VALUES ($1, 'booking_confirmation', '+919845012346', 'exotel', 'retry', 2, now(), 'http_429')`,
        [clinic],
      );
      const columns = 'id, business_id, appointment_id, kind, to_phone, provider, provider_ref, status, attempts, error, sent_at, next_attempt_at, failed_at, created_at, updated_at';
      const before = (await old.db.query(`SELECT ${columns} FROM sms_messages ORDER BY id`)).rows;
      expect((await migrate(old.db)).applied).toEqual(['0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys']);
      expect((await old.db.query(`SELECT ${columns} FROM sms_messages ORDER BY id`)).rows).toEqual(before);
      // Messages from before 0007 name no call and never wait: they are retried and reported as before.
      expect((await old.db.query(`SELECT count(*)::int AS n FROM sms_messages WHERE call_sid IS NULL AND next_check_at IS NULL AND call_checks = 0 AND call_ended_at IS NULL`)).rows[0].n).toBe(2);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the time each SMS may last be sent (0008)', () => {
  const notNullViolation = '23502';
  const insert = (businessId: string, columns: Record<string, unknown>) => {
    const all: Record<string, unknown> = { business_id: businessId, kind: 'booking_confirmation', to_phone: '+919845012345', provider: 'exotel', ...columns };
    const names = Object.keys(all);
    return t.db.query<{ id: string }>(`INSERT INTO sms_messages (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(all));
  };

  it('gives every message its send_by, never earlier than when it was recorded', async () => {
    const clinic = await createBusiness('Send-by clinic');
    const recorded = new Date('2026-10-15T12:35:00Z');
    await expectPgError(insert(clinic, { created_at: recorded }), notNullViolation);
    await expectPgError(insert(clinic, { created_at: recorded, send_by: new Date(recorded.getTime() - 1_000) }), pgErrorCodes.checkViolation);
    // A confirmation recorded late keeps its booking's limit, up to the very moment it is recorded.
    await insert(clinic, { created_at: recorded, send_by: recorded });
    await insert(clinic, { created_at: recorded, send_by: new Date(recorded.getTime() + 25 * 60_000) });
  });

  it('adds 0008 to a database at 0007, giving every message the 25 minutes it had from when it was recorded', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0007-'));
    for (const file of ['0001_initial.sql', '0002_account_recovery.sql', '0003_token_booking.sql', '0004_clinic_dashboard.sql', '0005_voice_audio.sql', '0006_sms_messages.sql', '0007_sms_after_call.sql']) {
      await copyFile(new URL(`../db/migrations/${file}`, import.meta.url), join(dir, file));
    }
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(await old.db.query<{ id: string }>(`INSERT INTO businesses (name, category, public_key) VALUES ('Before send-by', 'clinic', 'pk_live_0008before00') RETURNING id`)).id;
      await old.db.query(
        `INSERT INTO sms_messages (business_id, kind, to_phone, provider, status, provider_ref, sent_at, created_at)
         VALUES ($1, 'booking_confirmation', '+919845012345', 'exotel', 'accepted', 'sid-0008-before', now(), '2026-12-02T16:44:17Z')`,
        [clinic],
      );
      await old.db.query(
        `INSERT INTO sms_messages (business_id, kind, to_phone, provider, status, attempts, call_sid, next_check_at, created_at)
         VALUES ($1, 'booking_confirmation', '+919845012346', 'exotel', 'waiting', 0, 'CA0008before0001', now(), '2026-12-02T16:48:23Z')`,
        [clinic],
      );
      const before = (await old.db.query(`SELECT * FROM sms_messages ORDER BY created_at`)).rows;
      expect((await migrate(old.db)).applied).toEqual(['0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys']);
      const after = (await old.db.query(`SELECT * FROM sms_messages ORDER BY created_at`)).rows;
      expect(after.map(({ send_by, ...rest }) => rest)).toEqual(before);
      expect(after.map((row) => row.send_by)).toEqual([new Date('2026-12-02T17:09:17Z'), new Date('2026-12-02T17:13:23Z')]);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('an SMS whose outcome is unknown (0009)', () => {
  const columnsFor = (businessId: string, columns: Record<string, unknown>) => ({
    business_id: businessId,
    kind: 'booking_confirmation',
    to_phone: '+919845012345',
    provider: 'exotel',
    // Both fixed, so the rows keep send_by >= created_at whatever the date the tests run on.
    created_at: new Date('2026-12-03T11:35:00Z'),
    send_by: new Date('2026-12-03T12:00:00Z'),
    ...columns,
  });
  const insertInto = (db: Queryable, all: Record<string, unknown>) => {
    const names = Object.keys(all);
    return db.query<{ id: string }>(`INSERT INTO sms_messages (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(all));
  };
  const ended = { call_ended_at: new Date('2026-12-03T11:40:00Z'), call_end_via: 'scheduled' };

  it('lets a message be unconfirmed: Exotel was asked and never answered, so it is neither failed nor due again', async () => {
    const clinic = await createBusiness('Unconfirmed clinic');
    const insert = (columns: Record<string, unknown>) => insertInto(t.db, columnsFor(clinic, columns));
    await insert({ ...ended, call_sid: 'CA0009unconfirmed01', status: 'unconfirmed', attempts: 1, error: 'timeout' });
    // A delivery report that comes later binds its SmsSid; the status can stay unconfirmed until it says more.
    await insert({ ...ended, call_sid: 'CA0009unconfirmed02', status: 'unconfirmed', attempts: 1, provider_ref: 'sid-0009-late' });
    // Never failed (no failed_at), never due for another attempt, never before its call ended, never without an attempt.
    await expectPgError(insert({ ...ended, call_sid: 'CA0009unconfirmed03', status: 'unconfirmed', attempts: 1, failed_at: new Date() }), pgErrorCodes.checkViolation);
    await expectPgError(insert({ ...ended, call_sid: 'CA0009unconfirmed04', status: 'unconfirmed', attempts: 1, next_attempt_at: new Date() }), pgErrorCodes.checkViolation);
    await expectPgError(insert({ call_sid: 'CA0009unconfirmed05', status: 'unconfirmed', attempts: 1 }), pgErrorCodes.checkViolation);
    await expectPgError(insert({ ...ended, call_sid: 'CA0009unconfirmed06', status: 'unconfirmed', attempts: 0 }), pgErrorCodes.checkViolation);
    // Any other new status is still refused.
    await expectPgError(insert({ ...ended, call_sid: 'CA0009unconfirmed07', status: 'unknown', attempts: 1 }), pgErrorCodes.checkViolation);
  });

  it('adds 0009 to a database at 0008, leaving every message as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0008-'));
    const files = ['0001_initial.sql', '0002_account_recovery.sql', '0003_token_booking.sql', '0004_clinic_dashboard.sql', '0005_voice_audio.sql', '0006_sms_messages.sql', '0007_sms_after_call.sql', '0008_sms_send_by.sql'];
    for (const file of files) await copyFile(new URL(`../db/migrations/${file}`, import.meta.url), join(dir, file));
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(await old.db.query<{ id: string }>(`INSERT INTO businesses (name, category, public_key) VALUES ('Before unconfirmed', 'clinic', 'pk_live_0009before00') RETURNING id`)).id;
      const insert = (columns: Record<string, unknown>) => insertInto(old.db, columnsFor(clinic, { created_at: new Date('2026-12-03T11:35:00Z'), ...columns }));
      await insert({ status: 'sending' });
      await insert({ status: 'accepted', provider_ref: 'sid-0009-accepted', sent_at: new Date('2026-12-03T11:36:00Z') });
      await insert({ status: 'failed', failed_at: new Date('2026-12-03T11:36:00Z'), error: 'http_400' });
      // At 0008 no message can be unconfirmed yet.
      await expectPgError(insert({ status: 'unconfirmed', error: 'timeout' }), pgErrorCodes.checkViolation);
      const before = (await old.db.query(`SELECT * FROM sms_messages ORDER BY status`)).rows;
      expect((await migrate(old.db)).applied).toEqual(['0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys']);
      expect((await old.db.query(`SELECT * FROM sms_messages ORDER BY status`)).rows).toEqual(before);
      await insert({ status: 'unconfirmed', error: 'timeout' });
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('takes a database at 0005, as production was until 4 Dec 2026, through 0006 to 0011 in one run, leaving every clinic, booking and call as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0005-production-'));
    const files = ['0001_initial.sql', '0002_account_recovery.sql', '0003_token_booking.sql', '0004_clinic_dashboard.sql', '0005_voice_audio.sql'];
    for (const file of files) await copyFile(new URL(`../db/migrations/${file}`, import.meta.url), join(dir, file));
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled, voice_clips_ready) VALUES ('Production clinic', 'clinic', 'pk_live_0005prod00000', '+918047000555', '+919800000555', true, true) RETURNING id`,
        ),
      ).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Already Booked', 1) RETURNING id`, [clinic])).id;
      await old.db.query(`INSERT INTO booking_sessions (business_id, doctor_id, weekday, starts_at, ends_at) VALUES ($1, $2, 1, '10:00', '13:00')`, [clinic, doc]);
      const at = (minutes: number) => new Date(Date.UTC(2026, 11, 7, 4, 30) + minutes * 60_000);
      const book = (token: number, columns: Record<string, unknown> = {}) => {
        const all: Record<string, unknown> = { business_id: clinic, doctor_id: doc, appt_date: '2026-12-07', token, starts_at: at(token * 15), ends_at: at(token * 15 + 15), phone: '+919845012345', channel: 'phone', ...columns };
        const names = Object.keys(all);
        return old.db.query(`INSERT INTO appointments (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(all));
      };
      // Bookings as production holds them at 0005: by phone with each SMS outcome the app could record (none
      // yet, accepted, failed, skipped), one whose confirmation had started, a walk-in, and a cancelled one.
      await book(1, { call_sid: 'call-sid-0005-none', language: 'kn' });
      await book(2, { call_sid: 'call-sid-0005-acc', confirmation_started_at: new Date('2026-12-03T11:00:00Z'), sms_status: 'accepted', sms_ref: 'sid-0005-accepted' });
      await book(3, { call_sid: 'call-sid-0005-fail', confirmation_started_at: new Date('2026-12-03T11:05:00Z'), sms_status: 'failed' });
      await book(4, { call_sid: 'call-sid-0005-skip', confirmation_started_at: new Date('2026-12-03T11:10:00Z'), sms_status: 'skipped' });
      await book(5, { call_sid: 'call-sid-0005-mid', confirmation_started_at: new Date('2026-12-03T11:15:00Z'), language: 'hi' });
      await book(6, { channel: 'walk_in', phone: null, patient_name: 'Walk-in patient' });
      await book(7, { call_sid: 'call-sid-0005-gone', status: 'cancelled', cancelled_at: new Date('2026-12-03T11:20:00Z') });
      await old.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, language) VALUES ('call-sid-0005-live', $1, '+919845012346', 'en')`, [clinic]);
      const before = await snapshot(old.db);
      expect(before.appointments).toHaveLength(7);

      expect(await migrate(old.db)).toEqual({
        applied: ['0006_sms_messages', '0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys'],
        alreadyApplied: ['0001_initial', '0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard', '0005_voice_audio'],
      });
      const after = await snapshot(old.db);
      // Every table that existed is exactly as it was, every booking included, but for each clinic's own
      // booking SMS switch (0010), off, and the call's reception attempts (0011), none; the only new table is
      // sms_messages, empty: no SMS is recorded or sent for a booking made before.
      const asBefore = (table: string) => (table === 'businesses' ? after[table].map(clinicBefore0010) : table === 'call_sessions' ? after[table].map(callBefore0011) : after[table]);
      for (const table of Object.keys(before)) expect(asBefore(table), table).toEqual(before[table]);
      expect(Object.keys(after).filter((table) => !(table in before))).toEqual(['sms_messages']);
      expect(after.sms_messages).toEqual([]);
      // The new rules hold at once, for bookings made from now on.
      const booked = one(await old.db.query<{ id: string }>(`SELECT id FROM appointments WHERE call_sid = 'call-sid-0005-none'`)).id;
      await insertInto(old.db, { ...columnsFor(clinic, { ...ended, status: 'unconfirmed', attempts: 1, error: 'timeout', call_sid: 'call-sid-0005-none' }), appointment_id: booked });
      await expectPgError(insertInto(old.db, columnsFor(clinic, { ...ended, status: 'unconfirmed', attempts: 1, failed_at: new Date(), call_sid: 'call-sid-0005-x' })), pgErrorCodes.checkViolation);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("each clinic's own booking SMS switch (0010)", () => {
  const MIGRATIONS_TO_0009 = [
    '0001_initial',
    '0002_account_recovery',
    '0003_token_booking',
    '0004_clinic_dashboard',
    '0005_voice_audio',
    '0006_sms_messages',
    '0007_sms_after_call',
    '0008_sms_send_by',
    '0009_sms_unconfirmed',
  ];

  it('adds 0010 to a database at 0009, as production is since 4 Dec 2026: booking SMS off for every clinic, every other value as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0009-'));
    for (const name of MIGRATIONS_TO_0009) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    try {
      // Two clinics, as production has: one taking phone bookings, with a booking and its activity, and one not.
      const booking = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled) VALUES ('Booking clinic', 'clinic', 'pk_live_0009clinic01', '+918047000901', '+919800000901', true) RETURNING id`,
        ),
      ).id;
      const other = one(await old.db.query<{ id: string }>(`INSERT INTO businesses (name, category, public_key) VALUES ('Other clinic', 'clinic', 'pk_live_0009clinic02') RETURNING id`)).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Before Switch', 1) RETURNING id`, [booking])).id;
      await old.db.query(
        `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, call_sid, confirmation_started_at, sms_status)
         VALUES ($1, $2, '2026-12-07', 1, '2026-12-07T04:30:00Z', '2026-12-07T04:45:00Z', '+919845012345', 'phone', 'call-sid-0009-skip', '2026-12-04T11:00:00Z', 'skipped')`,
        [booking, doc],
      );
      await old.db.query(`INSERT INTO audit_events (business_id, actor, action, details) VALUES ($1, 'admin', 'booking_settings_changed', '{"fields":["bookingEnabled"]}'), ($2, 'admin', 'clinic_created', NULL)`, [
        booking,
        other,
      ]);
      // At 0009 an admin's booking SMS switch can't be recorded yet.
      await expectPgError(old.db.query(`INSERT INTO audit_events (business_id, actor, action) VALUES ($1, 'admin', 'booking_sms_switched_on')`, [booking]), pgErrorCodes.checkViolation);
      const before = await snapshot(old.db);

      expect(await migrate(old.db)).toEqual({ applied: ['0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys'], alreadyApplied: MIGRATIONS_TO_0009 });
      const after = await snapshot(old.db);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      for (const table of Object.keys(before)) expect(table === 'businesses' ? after[table].map(clinicBefore0010) : after[table], table).toEqual(before[table]);

      // A clinic made from now on starts off too, and can't be neither on nor off.
      const fresh = one(await old.db.query<{ id: string; booking_sms_enabled: boolean }>(`INSERT INTO businesses (name, category, public_key) VALUES ('New clinic', 'clinic', 'pk_live_0010clinic03') RETURNING id, booking_sms_enabled`));
      expect(fresh.booking_sms_enabled).toBe(false);
      await expectPgError(old.db.query(`UPDATE businesses SET booking_sms_enabled = NULL WHERE id = $1`, [fresh.id]), '23502');
      // The switch's activity is recorded; any other new action is still refused.
      await old.db.query(`INSERT INTO audit_events (business_id, actor, action) VALUES ($1, 'admin', 'booking_sms_switched_on'), ($1, 'admin', 'booking_sms_switched_off')`, [booking]);
      await expectPgError(old.db.query(`INSERT INTO audit_events (business_id, actor, action) VALUES ($1, 'admin', 'sms_sent')`, [booking]), pgErrorCodes.checkViolation);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the database's list of clinic activity the same as the app's (AUDIT_ACTIONS)", async () => {
    const { def } = one(await t.db.query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'audit_events_action_check'`));
    expect([...def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual([...AUDIT_ACTIONS].sort());
  });
});

describe("each call's reception attempts (0011)", () => {
  const MIGRATIONS_TO_0010 = [
    '0001_initial',
    '0002_account_recovery',
    '0003_token_booking',
    '0004_clinic_dashboard',
    '0005_voice_audio',
    '0006_sms_messages',
    '0007_sms_after_call',
    '0008_sms_send_by',
    '0009_sms_unconfirmed',
    '0010_booking_sms_per_clinic',
  ];

  it('starts every call at 0 and takes only a whole number from 0 up', async () => {
    const clinic = await createBusiness('Reception attempts clinic');
    const call = (sid: string, attempts?: unknown) =>
      attempts === undefined
        ? t.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone) VALUES ($1, $2, '+919845012345')`, [sid, clinic])
        : t.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, reception_attempts) VALUES ($1, $2, '+919845012345', $3)`, [sid, clinic, attempts]);
    await call('attempts-call-new');
    expect(one(await t.db.query<{ n: number }>(`SELECT reception_attempts AS n FROM call_sessions WHERE call_sid = 'attempts-call-new'`)).n).toBe(0);
    await call('attempts-call-three', 3);
    await expectPgError(call('attempts-call-minus', -1), pgErrorCodes.checkViolation);
    await expectPgError(call('attempts-call-null', null), '23502');
  });

  it('adds 0011 (and 0012) to a database at 0010, as production was on 10 Dec 2026: calls under way start at 0 attempts, every other value as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0010-'));
    for (const name of MIGRATIONS_TO_0010) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    try {
      // A clinic taking phone bookings, with a booked call and a call under way when the migration runs.
      const clinic = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled, booking_sms_enabled) VALUES ('Live clinic', 'clinic', 'pk_live_0010clinic01', '+918047001001', '+919800001001', true, true) RETURNING id`,
        ),
      ).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Before Attempts', 1) RETURNING id`, [clinic])).id;
      const booked = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, call_sid)
           VALUES ($1, $2, '2026-12-14', 1, '2026-12-14T04:30:00Z', '2026-12-14T04:45:00Z', '+919845012345', 'phone', 'call-sid-0010-booked') RETURNING id`,
          [clinic, doc],
        ),
      ).id;
      await old.db.query(
        `INSERT INTO call_sessions (call_sid, business_id, caller_phone, language, doctor_id, appointment_id, steps) VALUES ('call-sid-0010-booked', $1, '+919845012345', 'kn', $2, $3, 3)`,
        [clinic, doc, booked],
      );
      await old.db.query(
        `INSERT INTO call_sessions (call_sid, business_id, caller_phone, wants_reception, steps, retry) VALUES ('call-sid-0010-live', $1, '+919845012346', true, 20, 'no_key')`,
        [clinic],
      );
      const before = await snapshot(old.db);

      expect(await migrate(old.db)).toEqual({ applied: ['0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys'], alreadyApplied: MIGRATIONS_TO_0010 });
      const after = await snapshot(old.db);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      for (const table of Object.keys(before)) expect(table === 'call_sessions' ? after[table].map(callBefore0011) : after[table], table).toEqual(before[table]);
      expect(after.call_sessions).toHaveLength(2);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("each call's unanswered menus (0012)", () => {
  const MIGRATIONS_TO_0011 = [
    '0001_initial',
    '0002_account_recovery',
    '0003_token_booking',
    '0004_clinic_dashboard',
    '0005_voice_audio',
    '0006_sms_messages',
    '0007_sms_after_call',
    '0008_sms_send_by',
    '0009_sms_unconfirmed',
    '0010_booking_sms_per_clinic',
    '0011_call_reception_attempts',
  ];

  it('starts every call with no menu and nothing unanswered, and takes only whole numbers from 0 up', async () => {
    const clinic = await createBusiness('Unanswered menus clinic');
    const call = (sid: string, columns: Record<string, unknown> = {}) => {
      const names = Object.keys(columns);
      return t.db.query(
        `INSERT INTO call_sessions (call_sid, business_id, caller_phone${names.map((n) => `, ${n}`).join('')}) VALUES ($1, $2, '+919845012345'${names.map((_, i) => `, $${i + 3}`).join('')})`,
        [sid, clinic, ...Object.values(columns)],
      );
    };
    await call('menus-call-new');
    expect(one(await t.db.query(`SELECT menu_steps, unanswered_menus FROM call_sessions WHERE call_sid = 'menus-call-new'`))).toEqual({ menu_steps: null, unanswered_menus: 0 });
    await call('menus-call-counted', { menu_steps: 7, unanswered_menus: 4 });
    await expectPgError(call('menus-call-minus-steps', { menu_steps: -1 }), pgErrorCodes.checkViolation);
    await expectPgError(call('menus-call-minus-count', { unanswered_menus: -1 }), pgErrorCodes.checkViolation);
    await expectPgError(call('menus-call-null-count', { unanswered_menus: null }), '23502');
  });

  it('adds 0012 to a database at 0011: calls under way start with no menu and nothing unanswered, every other value as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0011-'));
    for (const name of MIGRATIONS_TO_0011) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled, booking_sms_enabled) VALUES ('Live clinic', 'clinic', 'pk_live_0011clinic01', '+918047001101', '+919800001101', true, true) RETURNING id`,
        ),
      ).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Before Menus', 1) RETURNING id`, [clinic])).id;
      // A call on its way to the reception (F3), and one in the middle of the doctor menu.
      await old.db.query(
        `INSERT INTO call_sessions (call_sid, business_id, caller_phone, language, doctor_id, steps, wants_reception, reception_attempts) VALUES ('call-sid-0011-reception', $1, '+919845012345', 'hi', $2, 4, true, 2)`,
        [clinic, doc],
      );
      await old.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, steps, retry) VALUES ('call-sid-0011-menu', $1, '+919845012346', 3, 'wrong_key')`, [clinic]);
      const before = await snapshot(old.db);

      expect(await migrate(old.db)).toEqual({ applied: ['0012_call_unanswered_menus', '0013_call_doctor_change', '0014_call_wrong_keys'], alreadyApplied: MIGRATIONS_TO_0011 });
      const after = await snapshot(old.db);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      for (const table of Object.keys(before)) expect(table === 'call_sessions' ? after[table].map(callBefore0012) : after[table], table).toEqual(before[table]);
      expect(after.call_sessions).toHaveLength(2);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('changing doctor at the token offer (0013)', () => {
  const MIGRATIONS_TO_0012 = [
    '0001_initial',
    '0002_account_recovery',
    '0003_token_booking',
    '0004_clinic_dashboard',
    '0005_voice_audio',
    '0006_sms_messages',
    '0007_sms_after_call',
    '0008_sms_send_by',
    '0009_sms_unconfirmed',
    '0010_booking_sms_per_clinic',
    '0011_call_reception_attempts',
    '0012_call_unanswered_menus',
  ];

  it('starts every call with the offer, not the doctor menu, and takes only true or false', async () => {
    const clinic = await createBusiness('Doctor change clinic');
    const call = (sid: string, columns: Record<string, unknown> = {}) => {
      const names = Object.keys(columns);
      return t.db.query(
        `INSERT INTO call_sessions (call_sid, business_id, caller_phone${names.map((n) => `, ${n}`).join('')}) VALUES ($1, $2, '+919845012345'${names.map((_, i) => `, $${i + 3}`).join('')})`,
        [sid, clinic, ...Object.values(columns)],
      );
    };
    await call('doctor-change-new');
    expect(one(await t.db.query(`SELECT choosing_doctor FROM call_sessions WHERE call_sid = 'doctor-change-new'`))).toEqual({ choosing_doctor: false });
    await call('doctor-change-choosing', { choosing_doctor: true });
    await expectPgError(call('doctor-change-null', { choosing_doctor: null }), '23502');
  });

  it('adds 0013 (and 0014, which runs next) to a database at 0012: calls under way go on at the offer, every other value as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0012-'));
    for (const name of MIGRATIONS_TO_0012) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled, booking_sms_enabled) VALUES ('Live clinic', 'clinic', 'pk_live_0012clinic01', '+918047001201', '+919800001201', true, true) RETURNING id`,
        ),
      ).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Before Change', 1) RETURNING id`, [clinic])).id;
      // A call at an offer (F5 has counted its menu), and one on its way to the reception (F3).
      await old.db.query(
        `INSERT INTO call_sessions (call_sid, business_id, caller_phone, language, doctor_id, offer_date, offer_token, steps, menu_steps, unanswered_menus)
         VALUES ('call-sid-0012-offer', $1, '+919845012345', 'kn', $2, '2026-12-16', 4, 2, 2, 1)`,
        [clinic, doc],
      );
      await old.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, steps, wants_reception, reception_attempts) VALUES ('call-sid-0012-reception', $1, '+919845012346', 5, true, 1)`, [clinic]);
      const before = await snapshot(old.db);

      expect(await migrate(old.db)).toEqual({ applied: ['0013_call_doctor_change', '0014_call_wrong_keys'], alreadyApplied: MIGRATIONS_TO_0012 });
      const after = await snapshot(old.db);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      for (const table of Object.keys(before)) expect(table === 'call_sessions' ? after[table].map(callBefore0013) : after[table], table).toEqual(before[table]);
      expect(after.call_sessions).toHaveLength(2);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('keys pressed in a row that are not on the menu (0014)', () => {
  const MIGRATIONS_TO_0013 = [
    '0001_initial',
    '0002_account_recovery',
    '0003_token_booking',
    '0004_clinic_dashboard',
    '0005_voice_audio',
    '0006_sms_messages',
    '0007_sms_after_call',
    '0008_sms_send_by',
    '0009_sms_unconfirmed',
    '0010_booking_sms_per_clinic',
    '0011_call_reception_attempts',
    '0012_call_unanswered_menus',
    '0013_call_doctor_change',
  ];

  it('starts every call at 0, and takes no count below 0 and no NULL', async () => {
    const clinic = await createBusiness('Wrong keys clinic');
    const call = (sid: string, columns: Record<string, unknown> = {}) => {
      const names = Object.keys(columns);
      return t.db.query(
        `INSERT INTO call_sessions (call_sid, business_id, caller_phone${names.map((n) => `, ${n}`).join('')}) VALUES ($1, $2, '+919845012345'${names.map((_, i) => `, $${i + 3}`).join('')})`,
        [sid, clinic, ...Object.values(columns)],
      );
    };
    await call('wrong-keys-new');
    expect(one(await t.db.query(`SELECT wrong_keys FROM call_sessions WHERE call_sid = 'wrong-keys-new'`))).toEqual({ wrong_keys: 0 });
    await call('wrong-keys-two', { wrong_keys: 2 });
    await expectPgError(call('wrong-keys-below', { wrong_keys: -1 }), '23514');
    await expectPgError(call('wrong-keys-null', { wrong_keys: null }), '23502');
  });

  it('adds 0014 to a database at 0013: calls under way count from 0, every other value as it was', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0013-'));
    for (const name of MIGRATIONS_TO_0013) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    try {
      const clinic = one(
        await old.db.query<{ id: string }>(
          `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled, booking_sms_enabled) VALUES ('Live clinic', 'clinic', 'pk_live_0013clinic01', '+918047001301', '+919800001301', true, true) RETURNING id`,
        ),
      ).id;
      const doc = one(await old.db.query<{ id: string }>(`INSERT INTO doctors (business_id, name, menu_key) VALUES ($1, 'Dr. Before Keys', 1) RETURNING id`, [clinic])).id;
      // A call that has just pressed a key not on the offer, and one whose offer plays the doctor menu (0013).
      await old.db.query(
        `INSERT INTO call_sessions (call_sid, business_id, caller_phone, language, doctor_id, offer_date, offer_token, steps, retry, menu_steps)
         VALUES ('call-sid-0013-wrong', $1, '+919845012345', 'hi', $2, '2026-12-16', 4, 3, 'wrong_key', 2)`,
        [clinic, doc],
      );
      await old.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, doctor_id, steps, choosing_doctor) VALUES ('call-sid-0013-choosing', $1, '+919845012346', $2, 2, true)`, [clinic, doc]);
      const before = await snapshot(old.db);

      expect(await migrate(old.db)).toEqual({ applied: ['0014_call_wrong_keys'], alreadyApplied: MIGRATIONS_TO_0013 });
      const after = await snapshot(old.db);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      for (const table of Object.keys(before)) expect(table === 'call_sessions' ? after[table].map(callBefore0014) : after[table], table).toEqual(before[table]);
      expect(after.call_sessions).toHaveLength(2);
      expect((await migrate(old.db)).applied).toEqual([]);
    } finally {
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
