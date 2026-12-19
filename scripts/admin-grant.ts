/**
 * Grants or removes access to Kartha's admin dashboard (/admin). Kartha staff only: an admin can see
 * and change every clinic's data, including patients' phone numbers.
 *
 *   npm run admin:grant -- list
 *   npm run admin:grant -- grant --email you@example.com --operator "Your name"
 *   npm run admin:grant -- revoke --email someone@example.com --operator "Your name"
 *
 * The account must already exist (sign up at /app/signup, or accept an invitation). grant and revoke
 * only describe what they would do; to act, add --confirm --expect-host <database host>, copied from
 * that description, so the command can't change the wrong database by mistake. A non-local database
 * must use TLS (sslmode=require). Nothing in the app itself can grant admin access.
 */
import { existsSync } from 'node:fs';
import { AdminAccessError, findAdminCandidate, grantAdmin, listAdmins, revokeAdmin } from '../src/server/account/admins.ts';
import { readEnv } from '../src/server/config.ts';
import { createDatabase, one } from '../src/server/db/client.ts';
import { databaseHost, isLocalHost, readDatabaseUrl, UNREADABLE_DATABASE_URL } from '../src/server/db/target.ts';
import { istDateTime } from '../src/server/notify/messages.ts';

if (existsSync('.env')) process.loadEnvFile('.env');

/** A refusal shown to the operator. Thrown (not process.exit) so the database connection always closes. */
class Refusal extends Error {}
function fail(message: string): never {
  throw new Refusal(message);
}
function failEarly(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

const [command, ...args] = process.argv.slice(2);
const options: Record<string, string | true> = {};
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--')) failEarly(`Unexpected argument: ${args[i]}`);
  const next = args[i + 1];
  if (next === undefined || next.startsWith('--')) options[args[i].slice(2)] = true;
  else (options[args[i].slice(2)] = next), i++;
}
const text = (name: string): string => {
  const value = options[name];
  if (typeof value !== 'string' || !value.trim()) fail(`--${name} is required.`);
  return value.trim();
};

const url = readEnv('DATABASE_URL') ?? failEarly('DATABASE_URL is not set.');
const target = readDatabaseUrl(url) ?? failEarly(UNREADABLE_DATABASE_URL);
const local = isLocalHost(databaseHost(target));
console.log(`Database: ${target.host}${target.pathname}${local ? ' (local)' : ''}`);
if (!local && !['require', 'verify-ca', 'verify-full'].includes(target.searchParams.get('sslmode') ?? '')) {
  failEarly('This database is not local and its URL does not require TLS (add sslmode=require). Refusing to connect.');
}

const db = createDatabase(url);
try {
  // The database's clock records when access was granted, not this computer's.
  const now = one(await db.query<{ now: Date }>('SELECT now() AS now')).now;
  switch (command) {
    case 'list': {
      const admins = await listAdmins(db);
      if (!admins.length) console.log('No admins.');
      for (const a of admins) console.log(`${a.email}  (${a.name})  granted ${istDateTime(a.granted_at)} by ${a.granted_by}`);
      break;
    }
    case 'grant':
    case 'revoke': {
      const email = text('email');
      const operator = text('operator');
      const account = await findAdminCandidate(db, email);
      console.log(`Account ${account.email} (${account.name}): ${account.is_admin ? 'an admin now' : 'not an admin now'}.`);
      if (options.confirm !== true) {
        console.log(`\nDry run: would ${command} admin access. Add --confirm --expect-host ${target.host} to do it.`);
        break;
      }
      if (text('expect-host') !== target.host) fail(`--expect-host is ${options['expect-host']}, but DATABASE_URL points at ${target.host}. Nothing was changed.`);
      if (command === 'grant') {
        await grantAdmin(db, { email, operator, now });
        console.log(`✓ ${account.email} can now use /admin.`);
      } else {
        await revokeAdmin(db, { email, operator, now });
        console.log(`✓ ${account.email} can no longer use /admin, from their next request.`);
      }
      break;
    }
    default:
      fail('Usage: npm run admin:grant -- list|grant|revoke [--email … --operator …] (see scripts/admin-grant.ts).');
  }
} catch (error) {
  if (!(error instanceof Refusal || error instanceof AdminAccessError)) throw error;
  console.error(`✗ ${error.message}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
