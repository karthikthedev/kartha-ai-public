/**
 * Applies pending database migrations (db/migrations/*.sql) to DATABASE_URL.
 *
 *   npm run db:migrate                     a local database
 *   npm run db:migrate -- --dry-run        list what would be applied, changing nothing
 *   npm run db:migrate -- --allow-remote --expect-host <host>   a hosted database (docs/ARCHITECTURE.md > Migrating production)
 *
 * Reads .env if present (a DATABASE_URL set in the shell wins). For a hosted database, use the direct (non-pooled)
 * connection string. The API never migrates automatically; run this deliberately before deploying schema changes.
 */
import { existsSync } from 'node:fs';
import { createDatabase } from '../src/server/db/client.ts';
import { migrate, migrationArgsProblem, migrationTargetProblem, pendingMigrations } from '../src/server/db/migrate.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env (see README > Local development).');
  process.exit(1);
}
const args = process.argv.slice(2);
const problem = migrationArgsProblem(args) ?? migrationTargetProblem(url, args);
if (problem) {
  console.error(problem);
  process.exit(1);
}

const db = createDatabase(url);
try {
  const { host, pathname } = new URL(url);
  if (args.includes('--dry-run')) {
    const { pending, alreadyApplied } = await pendingMigrations(db);
    console.log(`Dry run on ${host}${pathname}: ${alreadyApplied.length} migration(s) applied, ${pending.length} pending.`);
    for (const name of pending) console.log(`  pending  ${name}`);
  } else {
    console.log(`Migrating ${host}${pathname} …`);
    const result = await migrate(db);
    for (const name of result.applied) console.log(`  applied  ${name}`);
    console.log(
      result.applied.length
        ? `✓ Applied ${result.applied.length} migration(s); ${result.alreadyApplied.length} were already applied.`
        : `✓ Up to date (${result.alreadyApplied.length} migration(s) already applied).`,
    );
  }
} finally {
  await db.close();
}
