/**
 * Sets up a clinic for phone token booking from a JSON file: its doctors and their hours, holidays,
 * the ExoPhone its calls arrive on, the reception number and the booking limits. Re-run it whenever
 * any of that changes (doctors are matched by name, so their appointments stay with them).
 *
 *   npm run clinic:setup -- --business <business id or public chat key> --file clinic.json
 *   npm run clinic:setup -- --business <…> --file clinic.json --apply
 *
 * Without --apply it only checks the file and shows what would change. See
 * scripts/clinic-setup.example.json for the format. Refuses a non-local database unless
 * --allow-remote is given (then double-check DATABASE_URL first). Like the dashboards, it never moves
 * an upcoming booking to another time, and bookings on newly closed days or with doctors being
 * switched off need --keep-bookings (they stay booked). Upcoming closures the file doesn't list, such
 * as ones the clinic added in its dashboard, are shown and removed only with --replace-closures.
 */
import { existsSync, readFileSync } from 'node:fs';
import { localDate } from '../src/server/booking/slots.ts';
import {
  applyCheckedSetup,
  closuresRemovedBy,
  clinicSetupSchema,
  describeDoctor,
  describeRemovedClosure,
  SetupChangedSinceCheck,
  setupImpact,
  setupProblems,
} from '../src/server/booking/setup.ts';
import { createDatabase, maybeOne } from '../src/server/db/client.ts';
import { databaseHost, isLocalHost, readDatabaseUrl, UNREADABLE_DATABASE_URL } from '../src/server/db/target.ts';

if (existsSync('.env')) process.loadEnvFile('.env');

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

const options: Record<string, string | true> = {};
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--')) fail(`Unexpected argument: ${args[i]}`);
  const next = args[i + 1];
  if (next === undefined || next.startsWith('--')) options[args[i].slice(2)] = true;
  else (options[args[i].slice(2)] = next), i++;
}
const business = typeof options.business === 'string' ? options.business : fail('Add --business <business id or public chat key>.');
const file = typeof options.file === 'string' ? options.file : fail('Add --file <clinic.json>.');

let raw: unknown;
try {
  raw = JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
  fail(`Could not read ${file}: ${error instanceof Error ? error.message : error}`);
}
const parsed = clinicSetupSchema.safeParse(raw);
if (!parsed.success) fail(`${file} has problems:\n  - ${setupProblems(parsed.error).join('\n  - ')}`);
const setup = parsed.data;

const url = process.env.DATABASE_URL ?? fail('DATABASE_URL is not set. Run `npm run setup:local` first.');
const host = databaseHost(readDatabaseUrl(url) ?? fail(UNREADABLE_DATABASE_URL));
if (!isLocalHost(host) && !options['allow-remote']) {
  fail(`DATABASE_URL points at ${host}, not a local database. Add --allow-remote to change a real clinic.`);
}

const db = createDatabase(url);
try {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(business);
  const row = maybeOne(
    await db.query<{ id: string; name: string; timezone: string; exophone: string | null }>(
      `SELECT id, name, timezone, exophone FROM businesses WHERE ${isUuid ? 'id' : 'public_key'} = $1`,
      [business],
    ),
  );
  if (!row) fail(`No business found for ${business}.`);
  const taken = maybeOne(await db.query<{ name: string }>(`SELECT name FROM businesses WHERE exophone = $1 AND id <> $2`, [setup.exophone, row.id]));
  if (taken) fail(`${setup.exophone} is already the ExoPhone of ${taken.name}.`);

  console.log(`${row.name} (${host})`);
  console.log(`  Calls arrive on ${setup.exophone}${row.exophone && row.exophone !== setup.exophone ? ` (was ${row.exophone})` : ''}; 9 goes to ${setup.receptionPhone}.`);
  console.log(`  Booking ${setup.bookingEnabled ? 'ON' : 'off'}: ${setup.bookingDays} day(s) ahead, at least ${setup.minNoticeMinutes} min notice, ${setup.maxBookingsPerPhonePerDay} booking(s) per number per day.`);
  for (const doctor of setup.doctors) {
    console.log(`  Key ${doctor.key}: ${doctor.name}${doctor.specialty ? `, ${doctor.specialty}` : ''}${doctor.active ? '' : ' (switched off)'}, ${doctor.slotMinutes}-minute tokens`);
    console.log(`         ${describeDoctor(doctor) || 'no sessions'}`);
  }
  for (const closure of setup.closures) console.log(`  Closed ${closure.date}${closure.doctorKey ? ` for key ${closure.doctorKey}` : ''}${closure.reason ? `: ${closure.reason}` : ''}`);

  // The dashboards' rules for upcoming bookings apply here too: never move one; keep and report the rest.
  const impact = await setupImpact(db, row.id, setup, new Date());
  const when = (a: { date: string; token: number }) => `${a.date} token ${a.token}`;
  for (const m of impact.moved) console.log(`  ✗ Upcoming booking ${when(m.appointment)} would move to another time (or stop existing).`);
  for (const k of impact.kept) console.log(`  ! Upcoming booking ${when(k.appointment)} stays booked, but ${k.why}.`);
  // Upcoming closures the file doesn't list (usually ones the clinic added in its dashboard) would reopen those days.
  const removing = await closuresRemovedBy(db, row.id, setup, localDate(new Date(), row.timezone));
  for (const c of removing) console.log(`  ! Closure ${describeRemovedClosure(c)} is not in the file, so it would be removed and that time reopened for booking.`);

  if (!options.apply) {
    console.log('\nNothing changed. Add --apply to save this.');
  } else if (impact.moved.length) {
    fail('Not applied: these hours would move upcoming bookings. Cancel or rebook them in the dashboard first, or keep their times.');
  } else if (impact.kept.length && !options['keep-bookings']) {
    fail('Not applied: add --keep-bookings to confirm the bookings listed above stay booked (and tell those patients).');
  } else if (removing.length && !options['replace-closures']) {
    fail('Not applied: add the closures listed above to the file to keep them, or add --replace-closures to remove them.');
  } else {
    // Checked again under every doctor's lock, as the dashboards do: nothing booked or closed since the
    // check above can slip past its rules, and --replace-closures removes only the closures it listed.
    try {
      await applyCheckedSetup(db, row.id, setup, { removing, keepBookings: Boolean(options['keep-bookings']) }, row.timezone, new Date());
    } catch (error) {
      if (error instanceof SetupChangedSinceCheck) fail('Not applied: bookings or closures changed since the check above. Nothing was saved; run it again.');
      throw error;
    }
    console.log('\n✓ Saved. Doctors left out of the file were switched off (their past appointments stay).');
    if (setup.bookingEnabled) console.log(`  Call ${setup.exophone} to try it.`);
  }
} finally {
  await db.close();
}
