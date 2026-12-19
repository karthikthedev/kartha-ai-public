/**
 * Operator-assisted account recovery, for an owner who has lost both their email and their phone.
 * Kartha staff only, after checking the owner's identity outside the app (docs/ARCHITECTURE.md >
 * Account recovery; /app/account-help says what owners are told).
 *
 *   npm run account:recover -- find --email owner@example.com            (or --user <user id>)
 *   npm run account:recover -- list
 *   npm run account:recover -- start --email owner@example.com --new-email new@example.com \
 *       --evidence "GST certificate checked; called the clinic's listed number" --operator "Name" [--hold-hours 72]
 *   npm run account:recover -- cancel --id <recovery id> --operator "Name"
 *   npm run account:recover -- complete --id <recovery id>
 *
 * start, cancel and complete only describe what they would do. To act, add
 *   --confirm --expect-host <database host> --expect-user <account id>
 * copied from that description, so the command can't run against the wrong database or account.
 * A non-local database must use TLS (sslmode=require). start and complete need email (RESEND_API_KEY,
 * EMAIL_FROM, APP_URL): the old address must be warned and the reset link can only go to the new
 * address. The link is never printed. Times come from the database, not this computer.
 */
import { existsSync } from 'node:fs';
import {
  cancelRecovery,
  completeRecovery,
  DEFAULT_HOLD_HOURS,
  findAccount,
  getRecovery,
  listOpenRecoveries,
  RECOVERY_LINK_HOURS,
  RecoveryError,
  startRecovery,
  type AccountSummary,
} from '../src/server/account/manual.ts';
import { resetLink } from '../src/server/account/reset-tokens.ts';
import { loadNotifyConfig, readEnv } from '../src/server/config.ts';
import { createDatabase, one } from '../src/server/db/client.ts';
import { databaseHost, isLocalHost, readDatabaseUrl, UNREADABLE_DATABASE_URL } from '../src/server/db/target.ts';
import { createNotifier } from '../src/server/notify/index.ts';
import { accountEmails, istDateTime } from '../src/server/notify/messages.ts';

if (existsSync('.env')) process.loadEnvFile('.env');

/** A refusal shown to the operator. Thrown (not process.exit) so the database connection always closes. */
class Refusal extends Error {}
function fail(message: string): never {
  throw new Refusal(message);
}
/** Before the database is opened there is nothing to close. */
function failEarly(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

const [command, ...args] = process.argv.slice(2);
const options: Record<string, string | true> = {};
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith("--")) failEarly(`Unexpected argument: ${args[i]}`);
  const next = args[i + 1];
  if (next === undefined || next.startsWith('--')) options[args[i].slice(2)] = true;
  else options[args[i].slice(2)] = next, i++;
}
const text = (name: string): string => {
  const value = options[name];
  if (typeof value !== 'string' || !value.trim()) fail(`--${name} is required.`);
  return value.trim();
};
const confirmed = options.confirm === true;

const problems: string[] = [];
const notifyConfig = loadNotifyConfig(readEnv, problems);
if (problems.length) failEarly(problems.join('\n✗ '));
const emailSender = createNotifier(notifyConfig).email;
const url = readEnv('DATABASE_URL') ?? failEarly('DATABASE_URL is not set.');
const target = readDatabaseUrl(url) ?? failEarly(UNREADABLE_DATABASE_URL);
const local = isLocalHost(databaseHost(target));
console.log(`Database: ${target.host}${target.pathname}${local ? ' (local)' : ''}`);
if (!local && !['require', 'verify-ca', 'verify-full'].includes(target.searchParams.get('sslmode') ?? '')) {
  failEarly('This database is not local and its URL does not require TLS (add sslmode=require). Refusing to connect.');
}

/** Before changing anything: the operator must name the database and the account they checked. */
function guard(userId: string) {
  if (!confirmed) return false;
  if (text('expect-host') !== target.host) fail(`--expect-host is ${options['expect-host']}, but DATABASE_URL points at ${target.host}. Nothing was changed.`);
  if (text('expect-user') !== userId) fail(`--expect-user is ${options['expect-user']}, but this would change account ${userId}. Nothing was changed.`);
  return true;
}
const confirmHint = (userId: string) => `Add --confirm --expect-host ${target.host} --expect-user ${userId} to do it.`;
const needEmail = () => {
  if (!emailSender || !notifyConfig.email) fail('Email is not configured (RESEND_API_KEY, EMAIL_FROM, APP_URL). Recoveries need it: the old address is warned and the link goes only to the new address.');
  return { sender: emailSender, appUrl: notifyConfig.email.appUrl };
};

function show(account: AccountSummary) {
  console.log(`Account ${account.userId}
  name:       ${account.name}
  email:      ${account.email}
  phone:      ${account.phone ?? '(none)'}
  created:    ${istDateTime(account.createdAt)}
  last login: ${account.lastLoginAt ? istDateTime(account.lastLoginAt) : '(never)'}
  business:   ${account.business ? `${account.business.name}${account.business.city ? `, ${account.business.city}` : ''} (${account.business.id})` : '(none)'}
  recovery:   ${account.openRecovery ? `open (${account.openRecovery.id}), to ${account.openRecovery.new_email}, from ${istDateTime(account.openRecovery.not_before)}` : '(none open)'}`);
}

const db = createDatabase(url);
try {
  async function lookup(): Promise<AccountSummary> {
    const account = typeof options.user === 'string' ? await findAccount(db, { userId: options.user }) : await findAccount(db, { email: text('email') });
    return account ?? fail('No account found.');
  }
  // The database's clock decides when a waiting period is over, not this computer's.
  const now = one(await db.query<{ now: Date }>('SELECT now() AS now')).now;

  switch (command) {
    case 'find': {
      show(await lookup());
      break;
    }

    case 'list': {
      const open = await listOpenRecoveries(db);
      if (!open.length) console.log('No open recoveries.');
      for (const r of open) console.log(`${r.id}  account ${r.user_id}  ${r.current_email} → ${r.new_email}  from ${istDateTime(r.not_before)}  (by ${r.operator})`);
      break;
    }

    case 'start': {
      const account = await lookup();
      show(account);
      const newEmail = text('new-email').toLowerCase();
      const holdHours = options['hold-hours'] === undefined ? DEFAULT_HOLD_HOURS : Number(options['hold-hours']);
      const evidence = text('evidence');
      const operator = text('operator');
      const email = needEmail();
      if (!guard(account.userId)) {
        console.log(`\nDry run: would move this account to ${newEmail} after a ${holdHours}-hour wait, and email a notice to ${account.email}. ${confirmHint(account.userId)}`);
        break;
      }
      const recovery = await startRecovery(db, {
        userId: account.userId,
        newEmail,
        evidence,
        operator,
        holdHours,
        now,
        notifyCurrentAddress: (to, notBefore) => email.sender.send({ to, ...accountEmails.recoveryStarted(notBefore) }),
      });
      console.log(`✓ Recovery ${recovery.id} started; it can be completed from ${istDateTime(recovery.not_before)}.`);
      console.log(`  Resend accepted the notice to ${account.email}. Delivery is not confirmed.`);
      break;
    }

    case 'cancel': {
      const operator = text('operator');
      const recovery = (await getRecovery(db, text('id'))) ?? fail('No recovery has that id.');
      console.log(`Recovery ${recovery.id} for account ${recovery.user_id}: to ${recovery.new_email}, started ${istDateTime(recovery.created_at)} by ${recovery.operator}.`);
      if (!guard(recovery.user_id)) {
        console.log(`\nDry run: would cancel it. ${confirmHint(recovery.user_id)}`);
        break;
      }
      await cancelRecovery(db, { id: recovery.id, operator, now, expectedUserId: recovery.user_id });
      console.log('✓ Cancelled. The account is unchanged.');
      break;
    }

    case 'complete': {
      const recovery = (await getRecovery(db, text('id'))) ?? fail('No recovery has that id.');
      console.log(`Recovery ${recovery.id} for account ${recovery.user_id}: to ${recovery.new_email}, can be completed from ${istDateTime(recovery.not_before)}.`);
      const email = needEmail();
      if (!guard(recovery.user_id)) {
        console.log(`\nDry run: would move the account to ${recovery.new_email}, end its sessions, remove its phone and old password, and email a reset link there. ${confirmHint(recovery.user_id)}`);
        break;
      }
      const done = await completeRecovery(db, {
        id: recovery.id,
        now,
        expectedUserId: recovery.user_id,
        sendLink: (to, token) => email.sender.send({ to, ...accountEmails.recoveryCompleted(resetLink(email.appUrl, token), RECOVERY_LINK_HOURS) }),
      });
      console.log(`✓ The account now uses ${done.new_email}; its sessions ended and its phone and old password were removed.`);
      console.log(`  Resend accepted the reset link email to ${done.new_email} (valid once, ${RECOVERY_LINK_HOURS} hours). Delivery is not confirmed.`);
      break;
    }

    default:
      fail('Usage: npm run account:recover -- find|list|start|cancel|complete [options] (see scripts/account-recover.ts).');
  }
} catch (error) {
  if (!(error instanceof Refusal || error instanceof RecoveryError)) throw error;
  console.error(`✗ ${error.message}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
