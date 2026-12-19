/** Test clinics for token booking: fictional doctors and numbers only. */
import { grantAdmin } from '../../src/server/account/admins.ts';
import { DESIGN_FLOWS, exotelQuery, runCall, type CallEvent, type GatherAnswer } from '../../src/server/booking/call-flow.ts';
import type { ExotelStep } from '../../src/server/booking/exotel.ts';
import { one, type Queryable } from '../../src/server/db/client.ts';
import { EXOTEL_SECRET, ORIGIN, SIGNUP_CODE, type Browser, type TestApp } from './app.ts';
import { heardIn } from './fake-speech.ts';

/** The instant at an India wall-clock time, e.g. ist('2026-10-15 18:05') (a Thursday). */
export const ist = (wall: string) => new Date(`${wall.replace(' ', 'T')}:00+05:30`);

export type TestDoctor = { name: string; specialty?: string; key: number; slotMinutes?: number; active?: boolean; weekdays?: number[]; sessions?: [string, string][] };

export type TestClinic = { businessId: string; publicKey: string; exophone: string; doctors: Record<string, string> };

let clinicCounter = 0;

/**
 * A clinic with booking switched on. By default: one doctor, Monday to Saturday 10:00-13:00 and
 * 17:00-20:00, 15-minute slots (tokens 1-12 in the morning, 13-24 in the evening), and booking SMS
 * switched on for the clinic (its own switch, businesses.booking_sms_enabled), as for the clinics these
 * tests were written for; whether anything is sent still depends on the app's booking SMS settings. A
 * clinic with it off passes `booking_sms_enabled: false`; `booking_sms_enabled: undefined` leaves the
 * column out, for the database's own default (off), and for a database from before 0010, which has none.
 */
export async function createClinic(
  db: Queryable,
  options: {
    name?: string;
    exophone?: string;
    receptionPhone?: string;
    doctors?: TestDoctor[];
    settings?: { booking_days?: number; min_notice_minutes?: number; max_bookings_per_phone_per_day?: number; booking_enabled?: boolean; booking_sms_enabled?: boolean };
  } = {},
): Promise<TestClinic> {
  const n = ++clinicCounter;
  const exophone = options.exophone ?? `+91804700${String(n).padStart(4, '0')}`;
  const settings = { booking_days: 2, min_notice_minutes: 10, max_bookings_per_phone_per_day: 2, booking_enabled: true, booking_sms_enabled: true, ...options.settings };
  const smsColumn = settings.booking_sms_enabled !== undefined;
  const business = one(
    await db.query<{ id: string; public_key: string }>(
      `INSERT INTO businesses (name, category, public_key, exophone, reception_phone, booking_enabled, booking_days, min_notice_minutes, max_bookings_per_phone_per_day${smsColumn ? ', booking_sms_enabled' : ''})
       VALUES ($1, 'clinic', $2, $3, $4, $5, $6, $7, $8${smsColumn ? ', $9' : ''}) RETURNING id, public_key`,
      [
        options.name ?? `Harbour Clinic ${n}`,
        `test_clinic_key_${String(n).padStart(6, '0')}`,
        exophone,
        options.receptionPhone ?? '+919800000099',
        settings.booking_enabled,
        settings.booking_days,
        settings.min_notice_minutes,
        settings.max_bookings_per_phone_per_day,
        ...(smsColumn ? [settings.booking_sms_enabled] : []),
      ],
    ),
  );
  const doctors: Record<string, string> = {};
  for (const d of options.doctors ?? [{ name: 'Dr. Ramesh Kumar', specialty: 'General physician', key: 1 }]) {
    const id = one(
      await db.query<{ id: string }>(
        `INSERT INTO doctors (business_id, name, specialty, menu_key, slot_minutes, active) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [business.id, d.name, d.specialty ?? null, d.key, d.slotMinutes ?? 15, d.active ?? true],
      ),
    ).id;
    doctors[d.name] = id;
    for (const weekday of d.weekdays ?? [1, 2, 3, 4, 5, 6]) {
      for (const [start, end] of d.sessions ?? [['10:00', '13:00'], ['17:00', '20:00']]) {
        await db.query(`INSERT INTO booking_sessions (business_id, doctor_id, weekday, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)`, [business.id, id, weekday, start, end]);
      }
    }
  }
  return { businessId: business.id, publicKey: business.public_key, exophone, doctors };
}

export const PASSWORD = 'long-enough-password';

/** A new owner account for an existing clinic (as an accepted invitation would make), signed in. */
export async function signInAsOwnerOf(app: TestApp, businessId: string, email: string, name = 'Clinic Owner'): Promise<Browser> {
  const browser = app.browser();
  const signup = await browser.post('/api/auth/signup', { name, email, password: PASSWORD, signupCode: SIGNUP_CODE });
  if (signup.status !== 201) throw new Error(`signup failed: ${JSON.stringify(signup.body)}`);
  await app.t.db.query(`INSERT INTO memberships (business_id, user_id) VALUES ($1, $2)`, [businessId, signup.body.user.id]);
  return browser;
}

/** A Kartha admin (granted the way `npm run admin:grant` does), signed in. */
export async function signInAsAdmin(app: TestApp, email: string, name = 'Kartha Admin'): Promise<Browser> {
  const browser = app.browser();
  const signup = await browser.post('/api/auth/signup', { name, email, password: PASSWORD, signupCode: SIGNUP_CODE });
  if (signup.status !== 201) throw new Error(`signup failed: ${JSON.stringify(signup.body)}`);
  await grantAdmin(app.t.db, { email, operator: 'Test operator', now: new Date() });
  return browser;
}

let callCounter = 0;

/**
 * Plays a whole phone call through the Exotel flows against the app, pressing `keys` in turn ('' = no
 * key; when they run out the caller hangs up). Returns what the caller heard, as words, and how it ended.
 * Once the call is over, the fake Exotel's Call Details reports it ended (unless `keepLive`), so a
 * booking's confirmation goes when the deferred work runs (app.settle()).
 */
export async function phoneCall(app: TestApp, clinic: { exophone: string }, keys: string[], from = '+919845012345', options: { keepLive?: boolean } = {}) {
  const call = { callSid: `dashboardcall${String(++callCounter).padStart(6, '0')}`, from, to: clinic.exophone };
  const queue = [...keys];
  const events = await runCall({
    request: (step: ExotelStep, digits) => app.handler(new Request(`${ORIGIN}/api/exotel/${EXOTEL_SECRET}/${step}?${exotelQuery(call, digits)}`)),
    press: async (_prompt: GatherAnswer) => (queue.length ? queue.shift()! : null),
  }, { flows: DESIGN_FLOWS });
  if (!options.keepLive) app.sms.endCall(call.callSid);
  const heard = await Promise.all(events.flatMap((e: CallEvent) => (e.type === 'say' ? [wordsHeard(app, e)] : [])));
  return { call, events, heard, end: events.at(-1) };
}

/** The words of one prompt: Exotel's text-to-speech text, or the sentences in the audio Google's (fake) voices made. */
export async function wordsHeard(app: Pick<TestApp, 'handler'>, prompt: { text?: string; audioUrl?: string }): Promise<string> {
  if (!prompt.audioUrl) return prompt.text ?? '';
  const res = await app.handler(new Request(`${ORIGIN}${new URL(prompt.audioUrl).pathname}`));
  return heardIn(new Uint8Array(await res.arrayBuffer()))
    .map((sentence) => sentence.text)
    .join(' ');
}

/** Books tokens directly in the database (as if other patients had booked them). */
export async function takeTokens(db: Queryable, clinic: TestClinic, doctorId: string, date: string, tokens: number[], phone = '+919811111111') {
  for (const token of tokens) {
    await db.query(
      `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel)
       VALUES ($1, $2, $3, $4, now() + interval '1 day', now() + interval '1 day 15 minutes', $5, 'walk_in')`,
      [clinic.businessId, doctorId, date, token, phone],
    );
  }
}
