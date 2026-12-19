import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exotelQuery } from '../src/server/booking/call-flow.ts';
import { MAX_STEPS, type ExotelStep } from '../src/server/booking/exotel.ts';
import { createApp, type ApiHandler } from '../src/server/app.ts';
import { createDatabase } from '../src/server/db/client.ts';
import { createTestApp, EXOTEL_SECRET, ORIGIN, type TestApp } from './helpers/app.ts';
import { createClinic, ist, phoneCall, wordsHeard, type TestClinic } from './helpers/booking.ts';

/**
 * What a phone booking survives, at the level of Exotel's requests:
 * - two callers on one token;
 * - a clinic that can't take bookings;
 * - a doctor switched off mid-call;
 * - a database failure while booking, and an answer lost after it;
 * - a caller who hangs up or keeps pressing the wrong key.
 *
 * Each test asserts what must hold however Exotel routes a failed step (the flows' failure branches are being
 * reworked in the failover work):
 * - a token is booked at most once;
 * - a booking is never lost, and never read back when it doesn't exist;
 * - a booking's confirmation is recorded once.
 *
 * PGlite runs one transaction at a time, so these tests prove the logic of the guards, not PostgreSQL's
 * concurrency. There, the unique indexes are the final guard (docs/ARCHITECTURE.md).
 */

let app: TestApp;
const clock = ist('2026-10-15 18:05'); // a Thursday evening
beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
});
afterEach(async () => {
  await app.settle();
});
afterAll(async () => {
  await app?.stop();
});

const CALLER = '+919845012345';
const RECEPTION = '+919800000099'; // createClinic's fictional reception number
// Said when the call has no doctor to name (the clinic has no active one); otherwise the doctor is named.
const NO_FREE_TOKENS = 'Sorry, there are no free tokens with this doctor right now.';

type Call = { callSid: string; from: string; to: string };
let callCounter = 0;
const newCall = (clinic: TestClinic, from = CALLER): Call => ({ callSid: `reliabilitycall${String(++callCounter).padStart(6, '0')}`, from, to: clinic.exophone });

/** One step, requested as Exotel would. */
const step = (call: Call, name: ExotelStep, digits: string | null = null, handler: ApiHandler = app.handler) =>
  handler(new Request(`${ORIGIN}/api/exotel/${EXOTEL_SECRET}/${name}?${exotelQuery(call, digits)}`));

/** Takes a call to its first offer: the greeting, English (1), and, with one doctor, straight to the tokens. */
async function toOffer(call: Call, handler: ApiHandler = app.handler) {
  expect((await step(call, 'menu', null, handler)).status).toBe(200);
  expect((await step(call, 'language', '1', handler)).status).toBe(302);
  expect((await step(call, 'offer', null, handler)).status).toBe(200);
  const offered = (await session(call)).offer_token;
  expect(offered).toEqual(expect.any(Number));
  return offered!;
}

async function session(call: Call) {
  const result = await app.t.db.query<{ offer_token: number | null; appointment_id: string | null }>(
    `SELECT offer_token, appointment_id FROM call_sessions WHERE call_sid = $1`,
    [call.callSid],
  );
  return result.rows[0];
}

async function bookings(clinic: TestClinic) {
  const result = await app.t.db.query<{ token: number; call_sid: string | null; status: string }>(
    `SELECT token, call_sid, status FROM appointments WHERE business_id = $1 ORDER BY token`,
    [clinic.businessId],
  );
  return result.rows;
}

async function confirmations(clinic: TestClinic) {
  const result = await app.t.db.query<{ appointment_id: string }>(
    `SELECT appointment_id FROM sms_messages WHERE business_id = $1 AND kind = 'booking_confirmation'`,
    [clinic.businessId],
  );
  return result.rows;
}

/** What a Gather answer says, as the caller hears it. */
async function heard(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  const answer = (await res.json()) as { gather_prompt: { text?: string; audio_url?: string } };
  return wordsHeard(app, { text: answer.gather_prompt.text, audioUrl: answer.gather_prompt.audio_url });
}

/** Silences and records the API's error log while `run` runs. */
async function withErrorLog(run: () => Promise<void>): Promise<string> {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await run();
    return errors.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
  } finally {
    errors.mockRestore();
  }
}

describe('two callers and one token', () => {
  it('books the token for exactly one of two calls that press 1 at the same moment, and offers the other the next token', async () => {
    const clinic = await createClinic(app.t.db);
    // A second connection, as a second function instance would have.
    const second = createDatabase(app.t.url, { maxConnections: 1 });
    try {
      const other = createApp({ ...app.deps, db: second });
      const a = newCall(clinic, '+919845012345');
      const b = newCall(clinic, '+919845012346');
      const offered = await toOffer(a);
      expect(await toOffer(b, other)).toBe(offered);

      const answers = await Promise.all([step(a, 'choice', '1'), step(b, 'choice', '1', other)]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 302]);
      const [winner, loser] = answers[0].status === 200 ? [a, b] : [b, a];
      expect(await bookings(clinic)).toEqual([{ token: offered, call_sid: winner.callSid, status: 'booked' }]);
      expect((await session(loser)).appointment_id).toBeNull();

      // The loser's reception check sends them back to the offer, which now offers the next free token.
      expect((await step(loser, 'reception')).status).toBe(302);
      expect((await step(loser, 'offer')).status).toBe(200);
      const next = (await session(loser)).offer_token!;
      expect(next).toBeGreaterThan(offered);
      expect((await step(loser, 'choice', '1')).status).toBe(200);
      expect(await bookings(clinic)).toEqual([
        { token: offered, call_sid: winner.callSid, status: 'booked' },
        { token: next, call_sid: loser.callSid, status: 'booked' },
      ]);
      expect(await confirmations(clinic)).toHaveLength(2);
    } finally {
      await second.close();
    }
  });
});

describe('a clinic that cannot take a booking', () => {
  it.each([
    ['its only doctor is switched off', { active: false }, NO_FREE_TOKENS],
    ['its doctor has no working hours', { weekdays: [] }, 'Sorry, there are no free tokens with Doctor Ramesh Kumar right now.'],
  ])('says there are no free tokens and puts the caller through to the reception when %s, booking nothing', async (_case, doctor, sorry) => {
    const clinic = await createClinic(app.t.db, { doctors: [{ name: 'Dr. Ramesh Kumar', key: 1, ...doctor }] });
    const { heard: words, end } = await phoneCall(app, clinic, ['1', '9']);
    // The caller never hears an empty doctor menu: the language step goes straight to the tokens.
    expect(words[1]).toBe(`${sorry} Press 9 to talk to the reception.`);
    expect(end).toEqual({ type: 'connect', to: [RECEPTION] });
    expect(await bookings(clinic)).toEqual([]);
  });

  it('books nothing when the doctor is switched off between the offer and the key press, and then says there are no free tokens', async () => {
    const clinic = await createClinic(app.t.db);
    const call = newCall(clinic);
    await toOffer(call);
    await app.t.db.query(`UPDATE doctors SET active = false WHERE business_id = $1`, [clinic.businessId]);
    expect((await step(call, 'choice', '1')).status).not.toBe(200);
    expect(await bookings(clinic)).toEqual([]);
    expect((await step(call, 'reception')).status).toBe(302);
    // The call's doctor is named even though it was switched off.
    expect(await heard(await step(call, 'offer'))).toContain('Sorry, there are no free tokens with Doctor Ramesh Kumar, General physician, right now.');
  });
});

describe('failures while booking', () => {
  it('books nothing when the database fails while booking, logs no caller number or secret, and books once when the 1 comes again', async () => {
    const clinic = await createClinic(app.t.db);
    const call = newCall(clinic);
    const offered = await toOffer(call);
    const log = await withErrorLog(async () => {
      const transaction = vi.spyOn(app.deps.db, 'transaction').mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
      try {
        expect((await step(call, 'choice', '1')).status).toBe(500);
      } finally {
        transaction.mockRestore();
      }
    });
    expect(log).toContain('Connection terminated unexpectedly');
    expect(log).not.toContain(CALLER.slice(3));
    expect(log).not.toContain(EXOTEL_SECRET);
    expect(await bookings(clinic)).toEqual([]);
    expect(await confirmations(clinic)).toEqual([]);

    expect((await step(call, 'choice', '1')).status).toBe(200);
    expect(await bookings(clinic)).toEqual([{ token: offered, call_sid: call.callSid, status: 'booked' }]);
    expect(await confirmations(clinic)).toHaveLength(1);
  });

  it('finds the booking again when the answer to it was lost: one token, one confirmation, and the read-back', async () => {
    const clinic = await createClinic(app.t.db);
    const call = newCall(clinic);
    const offered = await toOffer(call);
    // The booking commits, then the call's own record of it fails, so the step answers an error.
    const query = app.deps.db.query.bind(app.deps.db);
    let failed = false;
    await withErrorLog(async () => {
      const spy = vi.spyOn(app.deps.db, 'query').mockImplementation(((sql: string, params?: unknown[]) => {
        if (!failed && sql.startsWith('UPDATE call_sessions') && sql.includes('appointment_id')) {
          failed = true;
          return Promise.reject(new Error('Connection terminated unexpectedly'));
        }
        return query(sql, params);
      }) as never);
      try {
        expect((await step(call, 'choice', '1')).status).toBe(500);
      } finally {
        spy.mockRestore();
      }
    });
    expect(failed).toBe(true);
    expect(await bookings(clinic)).toEqual([{ token: offered, call_sid: call.callSid, status: 'booked' }]);

    // Exotel repeats the request (or the caller presses 1 again): the same booking, never a second token.
    expect((await step(call, 'choice', '1')).status).toBe(200);
    expect(await heard(await step(call, 'booked'))).toContain(`Once again, your token number is ${offered}.`);
    expect(await bookings(clinic)).toEqual([{ token: offered, call_sid: call.callSid, status: 'booked' }]);
    expect(await confirmations(clinic)).toHaveLength(1);
    app.sms.endCall(call.callSid);
  });
});

describe('callers who leave or keep pressing', () => {
  it('books nothing and sends nothing when the caller hangs up during the offer', async () => {
    const clinic = await createClinic(app.t.db);
    const from = '+919845099999';
    const { end } = await phoneCall(app, clinic, ['1'], from);
    expect(end).toEqual({ type: 'hangup', reason: 'caller' });
    await app.settle();
    expect(await bookings(clinic)).toEqual([]);
    expect(await confirmations(clinic)).toEqual([]);
    expect(app.sms.requestsTo(from)).toEqual([]);
  });

  it('puts a caller who keeps pressing a key the offer does not take through to the reception, booking nothing', async () => {
    const clinic = await createClinic(app.t.db);
    const { events, end } = await phoneCall(app, clinic, ['1', ...Array<string>(MAX_STEPS + 5).fill('5')]);
    expect(end).toEqual({ type: 'connect', to: [RECEPTION] });
    expect(events.filter((e) => e.type === 'press').length).toBeLessThanOrEqual(MAX_STEPS + 1);
    expect(await bookings(clinic)).toEqual([]);
  });
});
