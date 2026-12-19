/**
 * Booking SMS readiness check: are the Exotel and DLT settings for booking confirmations present and
 * valid, does the text Kartha sends follow the approved DLT template, and what do the DLT content rules
 * say about it?
 *
 *   npm run sms:check
 *
 * Uses the same settings as the app (from the environment or .env). Sends nothing and makes no network
 * request. Prints the sender ID and the DLT ids and texts (none of them secret), never the Exotel
 * account SID, API key or token. Exits with 1 when booking SMS isn't ready. docs/INTEGRATIONS.md says
 * when to run it.
 */
import { existsSync } from 'node:fs';
import { bookingSmsReadiness } from '../src/server/booking/sms-readiness.ts';
import { readEnv } from '../src/server/config.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const report = bookingSmsReadiness(readEnv);
const marks = { ok: '✓', warn: '!', error: '✗', info: '·' };
let section = '';
for (const line of report.lines) {
  if (line.section !== section) {
    section = line.section;
    console.log(`\n${section}`);
  }
  console.log(`  ${marks[line.level]} ${line.text}`);
}
process.exit(report.ready ? 0 : 1);
