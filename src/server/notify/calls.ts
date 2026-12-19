/**
 * Whether a caller's call has ended, from Exotel's Call Details (Voice v1, developer.exotel.com: Call
 * Details, `GET /v1/Accounts/<sid>/Calls/<CallSid>.json`, read 2 Dec 2026). A booking confirmation SMS
 * is sent only once this says the call is over (booking/confirm.ts).
 *
 * Exotel documents no end-of-call callback for an incoming call that runs a call flow: StatusCallback is
 * a parameter of calls placed through its API, and its Webhooks page says to "implement fallback logic
 * using the respective Details API". So Kartha asks.
 *
 * A call counts as over only when Exotel gives both a final Status (completed, failed, busy, no-answer,
 * canceled) and a real EndTime. Exotel's example of a live call shows Status "in-progress" with EndTime
 * null; on live incoming flow calls (2 Dec 2026) Call Details showed "ringing" with EndTime
 * "1970-01-01 05:30:00" while the call was live and for up to about 40 seconds after it ended, then
 * "completed" with the real EndTime, so a final Status alone is never trusted. Exotel notes that EndTime is
 * filled in asynchronously ("~2 minutes after call ends"); on those calls it took 15 to 42 seconds.
 *
 * Every request here only reads: nothing at Exotel changes. Numbers in Exotel's answers are never read or
 * kept.
 */
import { z } from 'zod';
import type { BookingSmsConfig } from '../config.ts';

/** How long one Call Details (or call list) request may take before Kartha stops waiting: the call then counts as not known to be over. */
export const EXOTEL_CALL_DETAILS_TIMEOUT_MS = 4_000;

/** Exotel's final call statuses (its "Call Status Values"; canceled as the status callback spells it). */
const FINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'busy', 'no-answer', 'canceled', 'cancelled']);
/** Exotel's time format, e.g. "2017-03-03 10:48:33" (no time zone is given). */
const EXOTEL_TIME = /^(\d{4})-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * What Kartha learned about one call:
 * - `ended`: a final Status and a real EndTime (as Exotel wrote it);
 * - `live`: Exotel knows the call and it isn't over yet, as far as Kartha can tell (no final Status, or
 *   no EndTime yet);
 * - `unknown`: no usable answer (an HTTP error, a timeout, an answer Kartha can't read).
 */
export type CallCheck = { state: 'ended'; status: string; endTime: string } | { state: 'live'; status: string } | { state: 'unknown'; reason: string };

export type CallStatusChecker = {
  /** `exotel`: Exotel's Call Details; `mock`: the offline stand-in for local development. */
  provider: 'exotel' | 'mock';
  /** Whether the call has ended. `endSignalAt`: when the call flow's call-end step came (the mock's only source). */
  check(callSid: string, hints: { endSignalAt: Date | null }): Promise<CallCheck>;
  /**
   * Whether Exotel lists any incoming call created in the last `withinMs` (null when it couldn't tell);
   * Exotel's list leaves a call out while it is live. The scheduled check asks this first, so it opens no
   * database connection when no confirmation can be waiting. The mock always says true.
   */
  recentIncomingCalls(now: Date, withinMs: number): Promise<boolean | null>;
};

/**
 * The clock Exotel's times are on: India time (UTC+05:30, no summer time). Exotel's documentation names no
 * time zone; on live calls (2 Dec 2026) Call Details gave StartTime and EndTime in India time.
 */
export const EXOTEL_TIME_ZONE = 'Asia/Kolkata';

const exotelClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: EXOTEL_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/**
 * An instant as Exotel writes its times, "YYYY-MM-DD HH:MM:SS", read on Exotel's clock (India time) to the
 * second, rounded down. Only the clock it is read on changes: the instant itself is never moved.
 */
export function exotelTime(at: Date): string {
  const part = Object.fromEntries(exotelClock.formatToParts(at).map((p) => [p.type, p.value]));
  return `${part.year}-${part.month}-${part.day} ${part.hour}:${part.minute}:${part.second}`;
}

/**
 * Exotel's DateCreated filter for the calls created from `from` to `to`, both ends written on Exotel's
 * clock, like the times it shows (exotelTime). Exotel's documentation names no time zone for it; a
 * read-only query on 2 Dec 2026 confirmed India time (docs/INTEGRATIONS.md, "Only after the call"): asked
 * for 22:13 to 22:19, it listed exactly the two calls created then. Read as UTC, that window would have
 * been 5½ hours later, still to come.
 */
export function createdBetween(from: Date, to: Date): string {
  return `gte:${exotelTime(from)};lte:${exotelTime(to)}`;
}

/** A real time from Exotel: its format and a year after 2000 (a live call's placeholder is 1970 or 0000, or empty). */
export function isExotelTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = EXOTEL_TIME.exec(value.trim());
  return match !== null && Number(match[1]) >= 2000;
}

const callAnswer = z.object({
  Call: z.object({
    Sid: z.string(),
    Status: z.string().max(40),
    EndTime: z.string().max(40).nullish(),
  }),
});

const listAnswer = z.object({ Calls: z.array(z.unknown()) });

/** What one Call Details answer says about the call it was asked about. */
export function readCallDetails(callSid: string, data: unknown): CallCheck {
  const parsed = callAnswer.safeParse(data);
  if (!parsed.success) return { state: 'unknown', reason: 'unreadable_answer' };
  const call = parsed.data.Call;
  if (call.Sid !== callSid) return { state: 'unknown', reason: 'other_call' };
  const status = call.Status.trim().toLowerCase();
  if (!/^[a-z-]{1,30}$/.test(status)) return { state: 'unknown', reason: 'unreadable_status' };
  if (FINAL_STATUSES.has(status) && isExotelTime(call.EndTime)) return { state: 'ended', status, endTime: call.EndTime.trim() };
  return { state: 'live', status };
}

const failure = (error: unknown) => (error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network_error');

/** Exotel's Call Details for the booking SMS's Exotel account (the same API key and token). */
export function createExotelCallStatusChecker(account: Pick<BookingSmsConfig, 'accountSid' | 'apiKey' | 'apiToken' | 'subdomain'>, send: typeof fetch = globalThis.fetch): CallStatusChecker {
  const base = `https://${account.subdomain}/v1/Accounts/${encodeURIComponent(account.accountSid)}/Calls`;
  const get = (url: string) =>
    send(url, {
      headers: { authorization: `Basic ${Buffer.from(`${account.apiKey}:${account.apiToken}`).toString('base64')}`, accept: 'application/json' },
      signal: AbortSignal.timeout(EXOTEL_CALL_DETAILS_TIMEOUT_MS),
    });
  return {
    provider: 'exotel',
    async check(callSid) {
      let res: Response;
      try {
        res = await get(`${base}/${encodeURIComponent(callSid)}.json`);
      } catch (error) {
        return { state: 'unknown', reason: failure(error) };
      }
      if (!res.ok) return { state: 'unknown', reason: `http_${res.status}` };
      return readCallDetails(callSid, await res.json().catch(() => null));
    },
    async recentIncomingCalls(now, withinMs) {
      // Exotel's Bulk Call Details filter: DateCreated as "gte:<from>;lte:<to>" (at most a month apart).
      const query = new URLSearchParams({
        Direction: 'inbound',
        PageSize: '1',
        DateCreated: createdBetween(new Date(now.getTime() - withinMs), new Date(now.getTime() + 5 * 60_000)),
      });
      try {
        const res = await get(`${base}.json?${query}`);
        if (!res.ok) return null;
        const parsed = listAnswer.safeParse(await res.json().catch(() => null));
        return parsed.success ? parsed.data.Calls.length > 0 : null;
      } catch {
        return null;
      }
    },
  };
}

/**
 * The offline stand-in for local development (BOOKING_SMS_CALL_STATUS=mock, only with the mock SMS
 * provider): it asks nobody, and counts a call as ended once the call flow's call-end step came for it. A
 * caller who hangs up during the read-back never reaches that step, so the mock never sees their call end.
 * Never proof of what Exotel reports.
 */
export function createMockCallStatusChecker(): CallStatusChecker {
  return {
    provider: 'mock',
    async check(_callSid, { endSignalAt }) {
      return endSignalAt ? { state: 'ended', status: 'completed', endTime: exotelTime(endSignalAt) } : { state: 'live', status: 'in-progress' };
    },
    async recentIncomingCalls() {
      return true;
    },
  };
}

export function createCallStatusChecker(config: BookingSmsConfig, send: typeof fetch = globalThis.fetch): CallStatusChecker {
  return config.callStatus === 'exotel' ? createExotelCallStatusChecker(config, send) : createMockCallStatusChecker();
}
