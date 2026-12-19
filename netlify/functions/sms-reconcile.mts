import type { Config } from '@netlify/functions';
import { runScheduledSmsCheck } from '../../src/server/main.ts';

/**
 * The scheduled check for booking SMS, every minute (src/server/main.ts, runScheduledSmsCheck): sends
 * each confirmation whose call Exotel's Call Details reports over, ends the ones past the send window, and
 * retries what certainly never reached Exotel. It is what makes the after-call SMS durable: it works from
 * the database alone, whatever happened to the requests made during the call. With booking SMS off it
 * returns at once and opens no database connection. Netlify runs scheduled functions only on published
 * deploys, for at most 30 seconds each, so the run's time is counted from its very first line
 * (scheduledRunBudget in src/server/booking/confirm.ts): no Exotel question or send starts that couldn't
 * end in time, and no database query runs within a second of the 30.
 */
export default async () => {
  const startedAt = Date.now(); // before any Exotel or database work, even loading the settings
  const result = await runScheduledSmsCheck(startedAt);
  return new Response(null, { status: 204, headers: { 'x-kartha-sms-check': result } });
};

export const config: Config = { schedule: '* * * * *' };
