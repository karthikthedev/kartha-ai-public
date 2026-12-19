import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database } from './client.ts';
import { databaseHost, isLocalHost, readDatabaseUrl, UNREADABLE_DATABASE_URL } from './target.ts';

/** Migrations are plain SQL files named like `0001_description.sql`, applied in name order. */
const MIGRATION_FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
/** Arbitrary constant identifying "the Kartha migration lock" for pg_advisory_xact_lock. */
const MIGRATION_LOCK_KEY = 4_820_917;

export const defaultMigrationsDir = new URL('../../../db/migrations/', import.meta.url);

export type MigrationResult = { applied: string[]; alreadyApplied: string[] };

/**
 * How long a migration may wait for a table lock before it gives up. While its ALTER TABLE waits, every later query on
 * that table queues behind it, and Exotel gives a call step only 5 seconds (docs/ARCHITECTURE.md), so this stays under that.
 */
export const MIGRATION_LOCK_TIMEOUT = '3s';

/** The host named by `--expect-host=<host>` or `--expect-host <host>` (as admin:grant takes it), if any. */
function expectedHost(args: readonly string[]): string | undefined {
  const i = args.findIndex((arg) => arg === '--expect-host' || arg.startsWith('--expect-host='));
  if (i < 0) return undefined;
  return args[i].includes('=') ? args[i].slice('--expect-host='.length) : args[i + 1];
}

/**
 * Why `npm run db:migrate` must not run with these arguments, or null when it may. An argument it doesn't know is
 * refused, not ignored: a mistyped `--dryrun` would otherwise apply the migrations for real.
 */
export function migrationArgsProblem(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run' || arg === '--allow-remote' || arg.startsWith('--expect-host=')) continue;
    if (arg === '--expect-host') i++; // its value
    else return `Unknown argument ${arg.slice(0, 40)}. db:migrate takes --dry-run, --allow-remote and --expect-host <host>. Nothing was changed.`;
  }
  return null;
}

/**
 * Why `npm run db:migrate` must not touch this database, or null when it may. A local database is always allowed;
 * any other host needs `--allow-remote` and `--expect-host <host>` naming that same host, so a stray DATABASE_URL in
 * the shell or `.env` can't migrate a database nobody meant to.
 */
export function migrationTargetProblem(url: string, args: readonly string[]): string | null {
  const target = readDatabaseUrl(url);
  if (!target) return `${UNREADABLE_DATABASE_URL} Nothing was changed.`;
  const host = databaseHost(target);
  if (isLocalHost(host)) return null;
  if (!args.includes('--allow-remote')) {
    return `DATABASE_URL points at ${host}, not a local database. To migrate it, add --allow-remote --expect-host ${host}.`;
  }
  const expected = expectedHost(args);
  if (expected !== host) {
    return expected
      ? `DATABASE_URL points at ${host}, but --expect-host names ${expected}. Nothing was changed.`
      : `--allow-remote also needs --expect-host <host>, naming the database you mean to migrate.`;
  }
  return null;
}

async function migrationFiles(dir: string | URL): Promise<string[]> {
  const files = (await readdir(dir)).filter((name) => MIGRATION_FILE.test(name)).sort();
  const numbers = files.map((name) => name.slice(0, 4));
  const duplicate = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (duplicate) throw new Error(`Two migrations share the number ${duplicate}`);
  return files;
}

/** Which migrations `migrate` would apply, changing nothing (not even creating schema_migrations). */
export async function pendingMigrations(
  db: Database,
  dir: string | URL = defaultMigrationsDir,
): Promise<{ pending: string[]; alreadyApplied: string[] }> {
  const names = (await migrationFiles(dir)).map((file) => file.replace(/\.sql$/, ''));
  const { rows } = await db.query<{ exists: boolean }>(`SELECT to_regclass('schema_migrations') IS NOT NULL AS exists`);
  const done = new Set(
    rows[0]?.exists ? (await db.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name) : [],
  );
  return { pending: names.filter((n) => !done.has(n)), alreadyApplied: names.filter((n) => done.has(n)) };
}

/**
 * Applies every pending migration, each in its own transaction.
 *
 * Safe to run concurrently and through a transaction-mode connection pooler: each migration takes a
 * transaction-scoped advisory lock and re-checks whether it was applied before running.
 * Migrations are only ever run by `npm run db:migrate`, never automatically by the API.
 */
export async function migrate(db: Database, dir: string | URL = defaultMigrationsDir): Promise<MigrationResult> {
  const files = await migrationFiles(dir);

  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const result: MigrationResult = { applied: [], alreadyApplied: [] };
  for (const file of files) {
    const name = file.replace(/\.sql$/, '');
    const sql = await readFile(typeof dir === 'string' ? join(dir, file) : new URL(file, dir), 'utf8');
    const applied = await db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      const existing = await tx.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (existing.rowCount) return false;
      // Set after the advisory lock, which may rightly wait for another migrator.
      await tx.query(`SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`);
      await tx.query(sql);
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      return true;
    });
    (applied ? result.applied : result.alreadyApplied).push(name);
  }
  return result;
}
