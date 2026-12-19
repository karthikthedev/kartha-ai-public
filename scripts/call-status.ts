/**
 * Read-only look at Exotel's Call Details, for the live test of the after-call SMS (docs/INTEGRATIONS.md):
 * how Exotel reports an incoming call that runs the Kartha flows while it is live and after it ends, how
 * long its EndTime takes to appear, and which time zone its times are in.
 *
 *   npm run call:status -- --latest            the newest incoming call in the last hour
 *   npm run call:status -- --sid <CallSid>     one call
 *   add --watch to ask every 10 seconds, printing each change, until EndTime appears (10 minutes at most)
 *
 * It contacts Exotel, with GET requests only (nothing at Exotel changes), so run it only with the owner's
 * approval (AGENTS.md §4). It reads EXOTEL_ACCOUNT_SID, EXOTEL_API_KEY, EXOTEL_API_TOKEN and
 * EXOTEL_SUBDOMAIN from the environment or .env and never prints them, nor any phone number: only each
 * call's Sid, Direction, Status, StartTime, EndTime and Duration.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { readEnv } from '../src/server/config.ts';
import { createdBetween, exotelTime, isExotelTime } from '../src/server/notify/calls.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const { values } = parseArgs({ options: { sid: { type: 'string' }, latest: { type: 'boolean' }, watch: { type: 'boolean' } } });
if (!values.sid === !values.latest) {
  console.error('Usage: npm run call:status -- --latest | --sid <CallSid>  [--watch]');
  process.exit(2);
}
const account = readEnv('EXOTEL_ACCOUNT_SID');
const key = readEnv('EXOTEL_API_KEY');
const token = readEnv('EXOTEL_API_TOKEN');
if (!account || !key || !token) {
  console.error('Set EXOTEL_ACCOUNT_SID, EXOTEL_API_KEY and EXOTEL_API_TOKEN (in .env or the environment).');
  process.exit(2);
}
const host = readEnv('EXOTEL_SUBDOMAIN') ?? 'api.exotel.com';
if (!/^api(\.in)?\.exotel\.com$/.test(host)) {
  console.error('EXOTEL_SUBDOMAIN must be api.exotel.com or api.in.exotel.com.');
  process.exit(2);
}
const base = `https://${host}/v1/Accounts/${encodeURIComponent(account)}/Calls`;
const headers = { authorization: `Basic ${Buffer.from(`${key}:${token}`).toString('base64')}`, accept: 'application/json' };

// Only these fields are read: the numbers in Exotel's answer are never read or printed.
const callFields = z.object({
  Sid: z.string(),
  Direction: z.string().nullish(),
  Status: z.string().nullish(),
  StartTime: z.string().nullish(),
  EndTime: z.string().nullish(),
  Duration: z.union([z.string(), z.number()]).nullish(),
});
type Call = z.infer<typeof callFields>;

async function get(url: string): Promise<unknown> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Exotel answered HTTP ${res.status}${res.status === 401 || res.status === 403 ? ' (does this API key have permission to read calls?)' : ''}`);
  return res.json();
}

/**
 * The newest incoming call Exotel lists for the last hour (the filter is India time, as Exotel reads it:
 * confirmed 2 Dec 2026). Exotel leaves a call out of its list while it is live: follow that one with --sid.
 */
async function latestSid(): Promise<string> {
  const now = new Date();
  const query = new URLSearchParams({
    Direction: 'inbound',
    PageSize: '50',
    DateCreated: createdBetween(new Date(now.getTime() - 60 * 60_000), new Date(now.getTime() + 5 * 60_000)),
  });
  const { Calls } = z.object({ Calls: z.array(callFields) }).parse(await get(`${base}.json?${query}`));
  if (!Calls.length) throw new Error('Exotel lists no incoming call in the last hour.');
  return Calls.reduce((a, b) => ((b.StartTime ?? '') > (a.StartTime ?? '') ? b : a)).Sid;
}

const describeCall = (c: Call) =>
  `status=${c.Status ?? '-'}  start=${c.StartTime || '-'}  end=${c.EndTime || '-'}${isExotelTime(c.EndTime) ? '' : ' (no EndTime yet)'}  duration=${c.Duration ?? '-'}  direction=${c.Direction ?? '-'}`;
const stamp = () => {
  const now = new Date();
  return `${exotelTime(now)} IST (${now.toISOString().slice(11, 19)}Z)`;
};

const sid = values.sid ?? (await latestSid());
console.log(`Call ${sid}, as Exotel's Call Details reports it (Kartha's clock first):`);
let last = '';
const until = Date.now() + 10 * 60_000;
for (;;) {
  const details = callFields.parse(z.object({ Call: z.unknown() }).parse(await get(`${base}/${encodeURIComponent(sid)}.json`)).Call);
  const line = describeCall(details);
  if (line !== last) console.log(`  ${stamp()}  ${line}`);
  last = line;
  if (!values.watch || isExotelTime(details.EndTime) || Date.now() > until) break;
  await new Promise((resolve) => setTimeout(resolve, 10_000));
}
console.log('Read only: nothing at Exotel was changed.');
