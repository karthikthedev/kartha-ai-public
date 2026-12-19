import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DESIGN_FLOWS,
  exotelQuery,
  FLOW_MESSAGE,
  LIVE_FLOWS,
  OPTION_A_FLOWS,
  RECOMMENDED_FLOWS,
  runCall,
  type CallEvent,
  type FlowSetup,
  type GatherAnswer,
  type ReceptionOutcome,
} from '../src/server/booking/call-flow.ts';
import { queueBookingConfirmation } from '../src/server/booking/confirm.ts';
import { EXOTEL_STEPS, MAX_RECEPTION_ATTEMPTS, MAX_STEPS, MENU_COUNTED, UNANSWERED_MENUS, WRONG_KEYS_LIMIT, type ExotelStep } from '../src/server/booking/exotel.ts';
import { noChoicePrompt, receptionHoldPrompt, receptionUnreachablePrompt, retrySentence, speechFailedPrompt } from '../src/server/booking/prompts.ts';
import type { Database } from '../src/server/db/client.ts';
import { createApp, type ApiHandler } from '../src/server/app.ts';
import { loadNotifyConfig } from '../src/server/config.ts';
import { createNotifier } from '../src/server/notify/index.ts';
import { createTestApp, EXOTEL_SECRET, ORIGIN, type TestApp } from './helpers/app.ts';
import { createClinic, ist, takeTokens, wordsHeard, type TestClinic } from './helpers/booking.ts';
import { startTestDatabase } from './helpers/database.ts';
import { heardIn } from './helpers/fake-speech.ts';

let app: TestApp;
let clock = ist('2026-10-15 18:05'); // a Thursday evening
beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
});
afterEach(async () => {
  await app.settle(); // each test's background sends finish inside that test
});
afterAll(async () => {
  await app?.stop();
});

const THURSDAY = '2026-10-15';
const CALLER = '+919845012345';
let callCounter = 0;
const newCallSid = () => `exotelcall${String(++callCounter).padStart(6, '0')}`;

type Call = { callSid: string; from: string; to: string };

/** Requests one step as Exotel would. */
function request(handler: ApiHandler, call: Call, step: ExotelStep | string, digits: string | null = null, secret = EXOTEL_SECRET) {
  return handler(new Request(`${ORIGIN}/api/exotel/${secret}/${step}?${exotelQuery(call, digits)}`));
}

/**
 * Plays a whole call through the Exotel flows, pressing `keys` in turn ('' = no key; when the keys run
 * out the caller hangs up). `beforePress` runs before each key, e.g. to let another patient book.
 * `said` is each prompt as Exotel got it (text, or an audio URL); `words` is what the caller heard.
 * Once the call is over the fake Exotel's Call Details reports it ended, unless `keepLive`.
 */
async function phoneCall(
  clinic: TestClinic,
  keys: string[],
  options: {
    from?: string;
    handler?: ApiHandler;
    callSid?: string;
    keepLive?: boolean;
    beforePress?: (prompt: GatherAnswer, step: ExotelStep) => Promise<void>;
    /** How the flows handle a failed step: DESIGN_FLOWS (each Gather's failure straight to the Connect, no retries) unless given. */
    flows?: FlowSetup;
    /** What happens at the reception once the Connect dials it (someone answers unless given). */
    reception?: ReceptionOutcome;
  } = {},
) {
  const call = { callSid: options.callSid ?? newCallSid(), from: options.from ?? CALLER, to: clinic.exophone };
  const queue = [...keys];
  const events = await runCall(
    {
      request: (step, digits) => request(options.handler ?? app.handler, call, step, digits),
      press: async (prompt, step) => {
        await options.beforePress?.(prompt, step);
        return queue.length ? queue.shift()! : null;
      },
      reception: options.reception && (async () => options.reception!),
    },
    { flows: options.flows ?? DESIGN_FLOWS },
  );
  if (!options.keepLive) app.sms.endCall(call.callSid);
  const handler = options.handler ?? app.handler;
  const words = await Promise.all(events.flatMap((e) => (e.type === 'say' ? [wordsHeard({ handler }, e)] : [])));
  return { call, events, said: said(events), words, end: events.at(-1) };
}

const said = (events: CallEvent[]) => events.flatMap((e) => (e.type === 'say' ? [e.text ?? e.audioUrl ?? ''] : []));

/**
 * What an audio URL from a Gather answer says, fetched as Exotel would: each sentence as
 * "<voice language>: <words>" (the fake Google voice writes them into the WAV file).
 */
async function listen(url: string, handler: ApiHandler = app.handler): Promise<string[]> {
  const res = await handler(new Request(`${ORIGIN}${new URL(url).pathname}`));
  expect(res.status, url).toBe(200);
  expect(res.headers.get('content-type')).toBe('audio/wav');
  return heardIn(new Uint8Array(await res.arrayBuffer())).map(({ voice, text }) => `${voice.slice(0, 2)}: ${text}`);
}

/** The clinic's bookings in calendar order (date, then token): the test clock stands still, so several share created_at. */
async function appointments(clinic: TestClinic) {
  const result = await app.t.db.query(
    `SELECT a.token, a.appt_date::text AS appt_date, a.phone, a.channel, a.language, a.status, a.call_sid, a.sms_status, a.whatsapp_status, d.name AS doctor
       FROM appointments a JOIN doctors d ON d.id = a.doctor_id WHERE a.business_id = $1 ORDER BY a.appt_date, a.token, a.created_at`,
    [clinic.businessId],
  );
  return result.rows;
}

const twoDoctors = [
  { name: 'Dr. Ramesh Kumar', specialty: 'General physician', key: 1 },
  { name: 'Dr. Priya Rao', specialty: "Children's doctor", key: 2 },
];

/** Every booking SMS setting, with fictional ids and the proposed five-variable template; BOOKING_SMS_ENABLED is left out. */
const BOOKING_SMS_SETTINGS: Record<string, string> = {
  EXOTEL_ACCOUNT_SID: 'kartha_test',
  EXOTEL_API_KEY: 'exotel-key',
  EXOTEL_API_TOKEN: 'exotel-token',
  EXOTEL_SMS_FROM: 'KARTHA',
  EXOTEL_DLT_ENTITY_ID: '1101000000000000001',
  EXOTEL_DLT_BOOKING_TEMPLATE_ID: '1107000000000000002',
  EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: 'Token {#numeric#} with {#alphanumeric#} at {#alphanumeric#} is booked for {#alphanumeric#}, {#alphanumeric#}. Please come 10 minutes early. -Kartha',
  EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: 'service_implicit',
};

/** The app with notify settings read by the real loader from `env`, and every request it makes recorded and refused. */
function appWithSettings(env: Record<string, string>) {
  const problems: string[] = [];
  const notify = loadNotifyConfig((name) => env[name] || undefined, problems);
  expect(problems).toEqual([]);
  const requested: string[] = [];
  const network: typeof fetch = async (input) => {
    requested.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    throw new Error('No request may leave while booking SMS is off');
  };
  return { handler: createApp({ ...app.deps, config: { ...app.config, notify }, notify: createNotifier(notify, network) }), requested };
}

describe('booking a token by phone', () => {
  it('welcomes the caller, takes their doctor and books the offered token, then reads it back', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Harbour Clinic', doctors: twoDoctors });
    const { said, words: heard, end, call } = await phoneCall(clinic, ['1', '2', '1', '']);

    expect(await listen(said[0])).toEqual([
      'en: Welcome to Harbour Clinic.',
      'en: For English, press 1.',
      'kn: ಕನ್ನಡಕ್ಕಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.',
      'hi: हिंदी के लिए तीन दबाएँ।',
    ]);
    // After 1, every prompt is Google's English voice as well (audio, not Exotel's text-to-speech), with
    // the same words as before.
    expect(said.every((prompt) => prompt.startsWith('https://kartha.test/api/voice/'))).toBe(true);
    expect(heard[1]).toBe(
      "Please choose your doctor. For Doctor Ramesh Kumar, General physician, press 1. For Doctor Priya Rao, Children's doctor, press 2. To talk to the reception, press 9.",
    );
    // The offer and the read-back name the doctor chosen, as the doctor menu named them; with another doctor at the
    // clinic, the offer also lets the caller change their doctor before anything is booked.
    expect(heard[2]).toBe(
      "For Doctor Priya Rao, Children's doctor, the next available token is number 18, today, Thursday 15 October, from 6:15 to 6:30 PM. Press 1 to book this token. Press 2 for the next token. Press 3 to choose a different doctor. Press 9 to talk to the reception.",
    );
    expect(heard[3]).toBe(
      "Your token with Doctor Priya Rao, Children's doctor, is booked. Token number 18, today, Thursday 15 October, from 6:15 to 6:30 PM. We will send these details to your phone by SMS. Once again, your token number is 18. Thank you for calling.",
    );
    expect(end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(await appointments(clinic)).toEqual([
      expect.objectContaining({ doctor: 'Dr. Priya Rao', token: 18, appt_date: THURSDAY, phone: CALLER, channel: 'phone', language: 'en', status: 'booked', call_sid: call.callSid }),
    ]);
  });

  it('sends the SMS confirmation only once Exotel reports the call over, and records what Exotel said', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Lakeview Clinic', doctors: twoDoctors });
    const from = '+919845000001';
    const smsBefore = app.sms.to(from).length;
    // Not one of the greetings in 20 that defer housekeeping (exotel.ts), so the deferred work below is exactly this call's.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { call } = await phoneCall(clinic, ['1', '1', '1', ''], { from }).finally(() => random.mockRestore());
    // Nothing is sent during the call: the confirmation waits in the database. (The work waiting is the
    // read-back's and the call-end step's watches for the end of the call, and the English "sorry"
    // sentences the language step gets ready.)
    expect(app.sms.to(from)).toHaveLength(smsBefore);
    expect(app.pendingWork()).toBe(3);
    const { rows: waiting } = await app.t.db.query(`SELECT status, attempts, call_sid, call_end_signal_at FROM sms_messages WHERE business_id = $1`, [clinic.businessId]);
    expect(waiting).toEqual([{ status: 'waiting', attempts: 0, call_sid: call.callSid, call_end_signal_at: clock }]);
    await app.settle();

    const sms = app.sms.to(from).at(-1)!;
    expect(sms.form.get('Body')).toBe('Token 18 with Dr. Ramesh Kumar at Lakeview Clinic is booked for Thu 15 Oct, 6:15-6:30 PM. Please come 10 minutes early. -Kartha');
    expect(sms.form.get('DltEntityId')).toBe('1101000000000000001');
    expect(sms.form.get('DltTemplateId')).toBe('1107000000000000002');
    expect(sms.form.get('From')).toBe('KARTHA');
    expect(sms.form.get('SmsType')).toBe('transactional');
    expect(sms.form.get('Priority')).toBe('normal');

    // SMS is the only message: nothing is recorded for WhatsApp, which Kartha no longer sends.
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ sms_status: 'accepted', whatsapp_status: null })]);
  });

  it('goes straight to the tokens when the clinic has one doctor', async () => {
    clock = ist('2026-10-15 09:00');
    const clinic = await createClinic(app.t.db);
    const { words: heard } = await phoneCall(clinic, ['1', '1', '']);
    expect(heard[1]).toMatch(/^For Doctor .+?, the next available token is number 1, today, Thursday 15 October, from 10:00 to 10:15 AM\./);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', token: 1 })]);
    await app.settle();
  });

  it('walks to the next token on 2, says when there are no more, and starts again on 1', async () => {
    clock = ist('2026-10-15 19:20');
    const clinic = await createClinic(app.t.db, { settings: { booking_days: 1 } });
    const { words: heard } = await phoneCall(clinic, ['1', '2', '2', '1', '1', '']);
    expect(heard.slice(1, 5).map((text) => /number (\d+)|no more/.exec(text)?.[0])).toEqual(['number 23', 'number 24', 'no more', 'number 23']);
    expect(heard[2]).toContain('from 7:45 to 8:00 PM');
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 23 })]);
    await app.settle();
  });

  it('rolls over to tomorrow after the last token of the day', async () => {
    clock = ist('2026-10-15 19:30');
    const clinic = await createClinic(app.t.db);
    const { words: heard } = await phoneCall(clinic, ['1', '2', '1', '']);
    expect(heard[1]).toContain('number 24, today');
    expect(heard[2]).toContain('number 1, tomorrow, Friday 16 October, from 10:00 to 10:15 AM');
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 1, appt_date: '2026-10-16' })]);
    await app.settle();
  });

  it('offers the next token when someone else books the offered one first', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const doctorId = clinic.doctors['Dr. Ramesh Kumar'];
    let taken = false;
    const { words: heard } = await phoneCall(clinic, ['1', '1', '1', ''], {
      // While the caller hears the first offer (token 18), another patient books it.
      beforePress: async (_prompt, step) => {
        if (!taken && step === 'offer') {
          await takeTokens(app.t.db, clinic, doctorId, THURSDAY, [18]);
          taken = true;
        }
      },
    });
    expect(heard[1]).toContain('number 18');
    expect(heard[2]).toContain('number 19'); // 18 went to the other patient
    expect(heard[3]).toContain('Token number 19');
    expect((await appointments(clinic)).map((a) => [a.token, a.phone])).toEqual([
      [18, '+919811111111'],
      [19, CALLER],
    ]);
    await app.settle();
  });

  it('says so when no token is free', async () => {
    clock = ist('2026-10-15 19:50');
    const clinic = await createClinic(app.t.db, { settings: { booking_days: 1 } });
    const { words: heard, events } = await phoneCall(clinic, ['1', '1', '9']);
    expect(heard[1]).toBe('Sorry, there are no free tokens with Doctor Ramesh Kumar, General physician, right now. Press 9 to talk to the reception.');
    expect(events.at(-1)).toEqual({ type: 'connect', to: ['+919800000099'] });
    expect(await appointments(clinic)).toEqual([]);
  });
});

/**
 * Knowing the doctor before booking. The doctor menu names every active doctor with their key; then every token
 * offer, every "no free tokens" and every read-back names the doctor it is about, as the menu named them, so the
 * caller hears whose token 1 books. At a clinic with another active doctor, 3 at the offer plays the doctor menu
 * again, inside the tokens flow (Exotel's flows have no way back to the doctors flow): its key chooses a doctor and
 * never books, and the next offer names that doctor.
 */
describe('knowing the doctor before booking', () => {
  const threeDoctors = [...twoDoctors, { name: 'Dr. Anil Shetty', specialty: 'ENT', key: 3 }];
  const DOCTOR_MENU =
    "Please choose your doctor. For Doctor Ramesh Kumar, General physician, press 1. For Doctor Priya Rao, Children's doctor, press 2. To talk to the reception, press 9.";
  const AT_18 = 'the next available token is number 18, today, Thursday 15 October, from 6:15 to 6:30 PM.';
  const KEYS_WITH_CHANGE = 'Press 1 to book this token. Press 2 for the next token. Press 3 to choose a different doctor. Press 9 to talk to the reception.';
  const KEYS_WITHOUT_CHANGE = 'Press 1 to book this token. Press 2 for the next token. Press 9 to talk to the reception.';
  const branches = (events: CallEvent[]) => events.flatMap((e) => (e.type === 'branch' ? [`${e.step} ${e.status}`] : []));
  const choosing = async (callSid: string) =>
    (await app.t.db.query<{ choosing_doctor: boolean }>(`SELECT choosing_doctor FROM call_sessions WHERE call_sid = $1`, [callSid])).rows[0].choosing_doctor;

  it('names the chosen doctor in the offer, lets the caller change doctor with 3, and books only the doctor named in the offer they pressed 1 on', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    // English; Dr. Priya Rao (2); 3 to change; Dr. Ramesh Kumar (1); 1 books his token.
    const { words, events, end, call } = await phoneCall(clinic, ['1', '2', '3', '1', '1', ''], { from: '+919845070001' });
    expect(words[1]).toBe(DOCTOR_MENU);
    expect(words[2]).toBe(`For Doctor Priya Rao, Children's doctor, ${AT_18} ${KEYS_WITH_CHANGE}`);
    expect(words[3]).toBe(DOCTOR_MENU); // played by the offer step, as the doctor menu was
    expect(words[4]).toBe(`For Doctor Ramesh Kumar, General physician, ${AT_18} ${KEYS_WITH_CHANGE}`);
    expect(words[5]).toMatch(/^Your token with Doctor Ramesh Kumar, General physician, is booked\. Token number 18, today/);
    // 3 and the doctor key each go round through the reception check (302) and back to the offer.
    expect(branches(events)).toEqual(['language 200', 'doctor 200', 'choice 302', 'reception 302', 'choice 302', 'reception 302', 'choice 200', 'call-end 200']);
    expect(end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', token: 18, phone: '+919845070001', status: 'booked' })]);
    expect(await choosing(call.callSid)).toBe(false);
  });

  it('never books on a key pressed at the doctor menu the offer plays, not even 1, and starts the new doctor from their first free token', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    // Doctor 1, 2 for his next token (19), 3, then 1 at the doctor menu: Dr. Ramesh Kumar again, from token 18. The
    // caller hangs up at that offer.
    const { words, call } = await phoneCall(clinic, ['1', '1', '2', '3', '1'], { from: '+919845070002' });
    expect(words[3]).toMatch(/^For Doctor Ramesh Kumar, General physician, the next available token is number 19,/);
    expect(words[4]).toBe(DOCTOR_MENU);
    expect(words[5]).toBe(`For Doctor Ramesh Kumar, General physician, ${AT_18} ${KEYS_WITH_CHANGE}`);
    expect(await appointments(clinic)).toEqual([]);
    expect(await choosing(call.callSid)).toBe(false);
  });

  it('reads 3 as a doctor at the doctor menu and as "a different doctor" at an offer, at a clinic with three doctors', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: threeDoctors });
    // Dr. Anil Shetty (3), 3 to change, Dr. Anil Shetty again (3), 1 books.
    const { words } = await phoneCall(clinic, ['1', '3', '3', '3', '1', ''], { from: '+919845070003' });
    expect(words[1]).toBe(`${DOCTOR_MENU.replace(' To talk to the reception, press 9.', '')} For Doctor Anil Shetty, ENT, press 3. To talk to the reception, press 9.`);
    expect(words[2]).toBe(`For Doctor Anil Shetty, ENT, ${AT_18} ${KEYS_WITH_CHANGE}`);
    expect(words[3]).toBe(words[1]);
    expect(words[4]).toBe(words[2]);
    expect(words[5]).toMatch(/^Your token with Doctor Anil Shetty, ENT, is booked\. Token number 18,/);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Anil Shetty', token: 18 })]);
  });

  it('says sorry and plays the doctor menu again after a wrong key there, and puts 9 through to the reception, booking nothing', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors, receptionPhone: '+919800000701' });
    const call = await phoneCall(clinic, ['1', '1', '3', '7', '9'], { from: '+919845070004' });
    expect(call.words[3]).toBe(DOCTOR_MENU);
    expect(call.words[4]).toBe(`Sorry, that key is not on the menu. ${DOCTOR_MENU}`);
    expect(call.end).toEqual({ type: 'connect', to: ['+919800000701'] });
    expect(await appointments(clinic)).toEqual([]);
  });

  it('names a clinic’s only doctor, offers no key 3 there, and treats 3 as a key not on the menu', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const { words } = await phoneCall(clinic, ['1', '3', '1', ''], { from: '+919845070005' });
    expect(words[1]).toBe(`For Doctor Ramesh Kumar, General physician, ${AT_18} ${KEYS_WITHOUT_CHANGE}`);
    expect(words[2]).toBe(`Sorry, that key is not on the menu. ${words[1]}`);
    expect(words[3]).toMatch(/^Your token with Doctor Ramesh Kumar, General physician, is booked\. Token number 18,/);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', token: 18 })]);
  });

  it('books nothing when the doctor is switched off while the caller hears their offer: it says so by name, and lets the caller choose another', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    let switchedOff = false;
    // Dr. Priya Rao (2); while her offer plays, the clinic switches her off; 1, then 3, then Dr. Ramesh Kumar (1), 1.
    const { words } = await phoneCall(clinic, ['1', '2', '1', '3', '1', '1', ''], {
      from: '+919845070006',
      beforePress: async (_prompt, step) => {
        if (step === 'offer' && !switchedOff) {
          await app.t.db.query(`UPDATE doctors SET active = false WHERE id = $1`, [clinic.doctors['Dr. Priya Rao']]);
          switchedOff = true;
        }
      },
    });
    expect(words[2]).toMatch(/^For Doctor Priya Rao, Children's doctor, the next available token is number 18,/);
    // Her 1 booked nothing: the next prompt says she has no free tokens, and offers the other doctor.
    expect(words[3]).toBe("Sorry, there are no free tokens with Doctor Priya Rao, Children's doctor, right now. Press 3 to choose a different doctor. Press 9 to talk to the reception.");
    expect(words[4]).toBe('Please choose your doctor. For Doctor Ramesh Kumar, General physician, press 1. To talk to the reception, press 9.');
    // The only active doctor now: no key 3 at his offer.
    expect(words[5]).toBe(`For Doctor Ramesh Kumar, General physician, ${AT_18} ${KEYS_WITHOUT_CHANGE}`);
    expect(words[6]).toMatch(/^Your token with Doctor Ramesh Kumar, General physician, is booked\./);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', token: 18 })]);
  });

  it('still names the doctor in the read-back after they are switched off once the booking is saved', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const switchOffFirst: ApiHandler = async (req, meta) => {
      if (new URL(req.url).pathname.endsWith('/booked')) await app.t.db.query(`UPDATE doctors SET active = false WHERE id = $1`, [clinic.doctors['Dr. Ramesh Kumar']]);
      return app.handler(req, meta);
    };
    const { words } = await phoneCall(clinic, ['1', '1', ''], { handler: switchOffFirst, from: '+919845070007' });
    expect(words[2]).toMatch(/^Your token with Doctor Ramesh Kumar, General physician, is booked\. Token number 18,/);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', token: 18, status: 'booked' })]);
  });

  it('changes doctor in Kannada too, naming each doctor in the English voice before their offer and the read-back', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    const { said } = await phoneCall(clinic, ['2', '1', '3', '2', '1', ''], { from: '+919845070008' });
    const RAMESH = 'en: Doctor Ramesh Kumar, General physician.';
    const PRIYA = "en: Doctor Priya Rao, Children's doctor.";
    const CHANGE = 'kn: ಬೇರೆ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಮೂರನ್ನು ಒತ್ತಿರಿ.';
    const offer = await listen(said[2]);
    expect([offer[0], offer[1]]).toEqual([RAMESH, 'kn: ಮುಂದಿನ ಲಭ್ಯವಿರುವ ಟೋಕನ್ ಸಂಖ್ಯೆ 18.']);
    expect(offer.slice(-2)).toEqual([CHANGE, 'kn: ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.']);
    expect(await listen(said[3])).toEqual(await listen(said[1])); // the doctor menu again
    expect((await listen(said[4])).slice(0, 2)).toEqual([PRIYA, 'kn: ಮುಂದಿನ ಲಭ್ಯವಿರುವ ಟೋಕನ್ ಸಂಖ್ಯೆ 18.']);
    expect((await listen(said[5])).slice(0, 2)).toEqual([PRIYA, 'kn: ನಿಮ್ಮ ಟೋಕನ್ ಬುಕ್ ಆಗಿದೆ.']);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Priya Rao', token: 18, language: 'kn' })]);
  });

  it('never books on a booking choice asked for twice: at worst the caller hears another doctor’s offer, by name', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: threeDoctors });
    const call = { callSid: newCallSid(), from: '+919845070009', to: clinic.exophone };
    for (const [step, digits] of [['menu', null], ['language', '1'], ['doctors', null], ['doctor', '1'], ['offer', null]] as const) {
      expect((await request(app.handler, call, step, digits)).status, step).toBe(200);
    }
    // 3 at the offer, and the same request again (a retry Exotel isn't documented to make): the copy reads its 3 as
    // Dr. Anil Shetty's key. Neither books, and the next offer names him, with 3 to change again.
    expect((await request(app.handler, call, 'choice', '3')).status).toBe(302);
    expect((await request(app.handler, call, 'choice', '3')).status).toBe(302);
    expect((await request(app.handler, call, 'reception')).status).toBe(302);
    const { gather_prompt: prompt } = (await (await request(app.handler, call, 'offer')).json()) as GatherAnswer;
    const offer = await wordsHeard(app, { text: prompt.text, audioUrl: prompt.audio_url });
    expect(offer).toBe(`For Doctor Anil Shetty, ENT, ${AT_18} ${KEYS_WITH_CHANGE}`);
    expect(await appointments(clinic)).toEqual([]);
  });

  it('works as before on a database without migration 0013: names the doctor, offers no key 3, and logs that it can’t', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0012-calls-'));
    const migrations = ['0001_initial', '0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard', '0005_voice_audio', '0006_sms_messages'];
    migrations.push('0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus');
    for (const name of migrations) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(' '));
    try {
      const column = await old.db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'call_sessions' AND column_name = 'choosing_doctor'`);
      expect(column.rows).toEqual([]);
      clock = ist('2026-10-15 18:05');
      const handler = createApp({ ...app.deps, db: old.db });
      const clinic = await createClinic(old.db, { doctors: twoDoctors });
      // Dr. Priya Rao; 3 isn't on her offer here, so it is a wrong key; then 1 books her token.
      const { words } = await phoneCall(clinic, ['1', '2', '3', '1', ''], { handler, from: '+919845070010' });
      expect(words[2]).toBe(`For Doctor Priya Rao, Children's doctor, ${AT_18} ${KEYS_WITHOUT_CHANGE}`);
      expect(words[3]).toBe(`Sorry, that key is not on the menu. ${words[2]}`);
      expect(words[4]).toMatch(/^Your token with Doctor Priya Rao, Children's doctor, is booked\./);
      const booked = await old.db.query(`SELECT d.name AS doctor, a.token FROM appointments a JOIN doctors d ON d.id = a.doctor_id WHERE a.business_id = $1`, [clinic.businessId]);
      expect(booked.rows).toEqual([{ doctor: 'Dr. Priya Rao', token: 18 }]);
      expect(logged.filter((line) => line.includes('(migration 0013)'))).toEqual([
        expect.stringMatching(/call_sessions\.choosing_doctor is missing \(migration 0013\): callers can't change their doctor at the token offer/),
        expect.stringMatching(/call_sessions\.choosing_doctor is missing \(migration 0013\)/),
      ]);
      expect(logged.join('\n')).not.toContain('9845070010');
    } finally {
      console.error = original;
      await app.settle();
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * A caller who doesn't answer a menu, or keeps pressing keys that aren't on it. A menu with no key plays three times
 * (once, then twice starting "Sorry, we didn't get your choice."), and a key that isn't on it plays the menu again
 * starting "Sorry, that key is not on the menu." After a whole menu with no key, or WRONG_KEYS_LIMIT keys in a row
 * that weren't on it, the caller hears why and that they are being put through, and goes to their own clinic's
 * reception instead of round the same menu again: nothing is chosen or booked after that, whatever key they press.
 */
describe("a caller who doesn't answer, or keeps pressing keys that aren't on the menu", () => {
  const SILENT = ['', '', '']; // a whole menu with no key: it plays three times
  const NO_KEY = "Sorry, we didn't get your choice. Please hold while we connect you to the reception.";
  const WRONG = 'Sorry, that key is not on the menu. Please hold while we connect you to the reception.';
  const DOCTOR_MENU =
    "Please choose your doctor. For Doctor Ramesh Kumar, General physician, press 1. For Doctor Priya Rao, Children's doctor, press 2. To talk to the reception, press 9.";
  const OFFER =
    'For Doctor Ramesh Kumar, General physician, the next available token is number 18, today, Thursday 15 October, from 6:15 to 6:30 PM. Press 1 to book this token. Press 2 for the next token. Press 9 to talk to the reception.';
  const noKeyAgain = (menu: string) => `Sorry, we didn't get your choice. ${menu}`;
  const wrongKeyAgain = (menu: string) => `Sorry, that key is not on the menu. ${menu}`;
  const doctorOfCall = async (callSid: string) =>
    (await app.t.db.query<{ doctor_id: string | null }>(`SELECT doctor_id FROM call_sessions WHERE call_sid = $1`, [callSid])).rows[0].doctor_id;
  /**
   * A clinic as after its first English call: the language step gets the "sorry" sentences ready after answering, and
   * only then do a menu's own repeats start "Sorry, we didn't get your choice." (until then they repeat the menu).
   */
  const readyClinic = async (db: Database, options: Parameters<typeof createClinic>[1] = {}, handler: ApiHandler = app.handler) => {
    const clinic = await createClinic(db, options);
    await phoneCall(clinic, ['1', '9'], { handler, from: '+919845090098' });
    await app.settle();
    return clinic;
  };

  it('plays the doctor menu three times to a caller who presses nothing, then says why and puts them through, instead of going round again', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await readyClinic(app.t.db, { doctors: twoDoctors, receptionPhone: '+919800000801' });
    const silent = await phoneCall(clinic, ['1', ...Array<string>(200).fill('')], { from: '+919845090001' });
    expect(silent.words.slice(1)).toEqual([DOCTOR_MENU, noKeyAgain(DOCTOR_MENU), noKeyAgain(DOCTOR_MENU), NO_KEY]);
    expect(silent.end).toEqual({ type: 'connect', to: ['+919800000801'] });
    // 2 pressed during the message: it must not choose Dr. Priya Rao.
    const late = await phoneCall(clinic, ['1', ...SILENT, '2', ...Array<string>(200).fill('')], { from: '+919845090012' });
    expect(late.words.slice(1)).toEqual(silent.words.slice(1));
    expect(late.end).toEqual({ type: 'connect', to: ['+919800000801'] });
    expect(await doctorOfCall(late.call.callSid)).toBeNull();
    expect(await appointments(clinic)).toEqual([]);
  });

  it('does the same at a token offer, and books nothing on a 1 pressed during that message', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await readyClinic(app.t.db, { receptionPhone: '+919800000802' });
    const call = await phoneCall(clinic, ['1', ...SILENT, '1', ...Array<string>(200).fill('')], { from: '+919845090002' });
    expect(call.words.slice(1)).toEqual([OFFER, noKeyAgain(OFFER), noKeyAgain(OFFER), NO_KEY]);
    expect(call.end).toEqual({ type: 'connect', to: ['+919800000802'] });
    expect(await appointments(clinic)).toEqual([]);
  });

  it(`puts a caller through after ${WRONG_KEYS_LIMIT} keys in a row that aren't on the menu, saying why, instead of ${MAX_STEPS} rounds`, async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors, receptionPhone: '+919800000803' });
    const call = await phoneCall(clinic, ['1', ...Array<string>(MAX_STEPS + 5).fill('7')], { from: '+919845090003' });
    expect(call.words.slice(1)).toEqual([DOCTOR_MENU, ...Array<string>(WRONG_KEYS_LIMIT - 1).fill(wrongKeyAgain(DOCTOR_MENU)), WRONG]);
    expect(call.end).toEqual({ type: 'connect', to: ['+919800000803'] });
    expect(await appointments(clinic)).toEqual([]);
  });

  it('counts only keys in a row: a key on the menu starts the count again, at the doctor menu and at the offers', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    // Two wrong keys, Dr. Ramesh Kumar; two wrong keys, the next token; two wrong keys, 1 books token 19.
    const call = await phoneCall(clinic, ['1', '7', '7', '1', '7', '7', '2', '7', '7', '1', ''], { from: '+919845090004' });
    expect(call.words.filter((w) => w.startsWith('Sorry, that key is not on the menu.'))).toHaveLength(6);
    expect(call.words.at(-1)).toMatch(/^Your token with Doctor Ramesh Kumar, General physician, is booked\. Token number 19,/);
    expect(call.end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', token: 19 })]);
  });

  it('puts through a caller who presses a wrong key and then nothing, saying it got no choice', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await readyClinic(app.t.db, { doctors: twoDoctors });
    const call = await phoneCall(clinic, ['1', '7', ...SILENT, ''], { from: '+919845090005' });
    expect(call.words.slice(1)).toEqual([DOCTOR_MENU, wrongKeyAgain(DOCTOR_MENU), noKeyAgain(DOCTOR_MENU), noKeyAgain(DOCTOR_MENU), NO_KEY]);
    expect(call.end).toEqual({ type: 'connect', to: ['+919800000099'] });
  });

  it('still puts a caller who keeps answering through at the step limit: here one who keeps asking for the next token', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    const call = await phoneCall(clinic, ['1', '1', ...Array<string>(MAX_STEPS + 5).fill('2')], { from: '+919845090006' });
    expect(call.said).toHaveLength(1 + MAX_STEPS);
    expect(call.words.filter((w) => w.startsWith('Sorry'))).toEqual([]);
    expect(call.end).toEqual({ type: 'connect', to: ['+919800000099'] });
    expect(await appointments(clinic)).toEqual([]);
  });

  it("says it in the caller's language, with the sentences their menus already use", async () => {
    for (const [key, language] of [['2', 'kn'], ['3', 'hi']] as const) {
      clock = ist('2026-10-15 18:05');
      const clinic = await createClinic(app.t.db);
      const silent = await phoneCall(clinic, [key, ...SILENT, ''], { from: '+919845090007' });
      expect(silent.said, language).toHaveLength(5);
      expect(await listen(silent.said[4]), language).toEqual(noChoicePrompt([language]).parts.map((part) => `${language}: ${part}`));
      expect(silent.end, language).toEqual({ type: 'connect', to: ['+919800000099'] });
      const wrong = await phoneCall(clinic, [key, '7', '7', '7', ''], { from: '+919845090008' });
      expect(wrong.said, language).toHaveLength(5);
      expect(await listen(wrong.said[4]), language).toEqual(
        [retrySentence(language, 'wrong_key'), ...receptionHoldPrompt(language).parts].map((part) => `${language}: ${part}`),
      );
      expect(wrong.end, language).toEqual({ type: 'connect', to: ['+919800000099'] });
      expect(await appointments(clinic), language).toEqual([]);
    }
  });

  it('goes on as any call sent to the reception when the reception check fails: one more try, the apology, then the failure branch', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors, receptionPhone: '+919800000809' });
    const checkFails: ApiHandler = async (req, meta) => (new URL(req.url).pathname.endsWith('/reception') ? new Response(null, { status: 500 }) : app.handler(req, meta));
    const call = await phoneCall(clinic, ['1', ...SILENT, ...Array<string>(20).fill('')], { handler: checkFails, from: '+919845090009' });
    expect(call.words.slice(4)).toEqual([NO_KEY, 'Please hold while we connect you to the reception.', "Sorry, because of a technical problem we can't continue right now."]);
    expect(call.events.filter((e) => e.type === 'failed')).toEqual([{ type: 'failed', step: 'offer', status: 404 }]);
    expect(call.end).toEqual({ type: 'connect', to: ['+919800000809'] });
    expect(await appointments(clinic)).toEqual([]);
  });

  it('works on a database without migration 0014: a silent caller is still put through after one menu, wrong keys at the step limit, logged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0013-calls-'));
    const migrations = ['0001_initial', '0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard', '0005_voice_audio', '0006_sms_messages', '0007_sms_after_call'];
    migrations.push('0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts', '0012_call_unanswered_menus', '0013_call_doctor_change');
    for (const name of migrations) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(' '));
    try {
      const column = await old.db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'call_sessions' AND column_name = 'wrong_keys'`);
      expect(column.rows).toEqual([]);
      clock = ist('2026-10-15 18:05');
      const handler = createApp({ ...app.deps, db: old.db });
      const clinic = await readyClinic(old.db, { doctors: twoDoctors }, handler);
      const silent = await phoneCall(clinic, ['1', ...SILENT, '2'], { handler, from: '+919845090010' });
      expect(silent.words.slice(1)).toEqual([DOCTOR_MENU, noKeyAgain(DOCTOR_MENU), noKeyAgain(DOCTOR_MENU), NO_KEY]);
      expect(silent.end).toEqual({ type: 'connect', to: ['+919800000099'] });
      const about0014 = () => logged.filter((line) => line.includes('(migration 0014)'));
      expect(about0014()).toEqual([]);
      const stuck = await phoneCall(clinic, ['1', ...Array<string>(MAX_STEPS + 5).fill('7')], { handler, from: '+919845090011' });
      expect(stuck.said).toHaveLength(1 + MAX_STEPS);
      expect(stuck.end).toEqual({ type: 'connect', to: ['+919800000099'] });
      // Logged at each menu played again after a wrong key: every one but the first menu.
      expect(about0014()).toEqual(
        Array<unknown>(MAX_STEPS - 1).fill(expect.stringMatching(/call_sessions\.wrong_keys is missing \(migration 0014\): keys pressed again and again that aren't on the menu are bounded only by the step limit/)),
      );
      expect(logged.join('\n')).not.toMatch(/98450900\d\d/);
      const booked = await old.db.query(`SELECT 1 FROM appointments WHERE business_id = $1`, [clinic.businessId]);
      expect(booked.rows).toEqual([]);
    } finally {
      console.error = original;
      await app.settle();
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('reaching the reception', () => {
  it('connects on 9 at the doctor menu and at an offer', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors, receptionPhone: '+919800000042' });
    expect((await phoneCall(clinic, ['1', '9'])).end).toEqual({ type: 'connect', to: ['+919800000042'] });
    expect((await phoneCall(clinic, ['1', '1', '9'])).end).toEqual({ type: 'connect', to: ['+919800000042'] });
    expect(await appointments(clinic)).toEqual([]);
  });

  it('replays the doctor menu after an unknown key, saying sorry first', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    const once = await phoneCall(clinic, ['1', '7', '1', '1', '']);
    expect(once.words[2]).toBe(`Sorry, that key is not on the menu. ${once.words[1]}`); // the doctor menu again
    expect(once.words[3]).toContain('number 18');
    await app.settle();
  });

  it('tells a number that already has the most bookings for the day, then connects it', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { settings: { max_bookings_per_phone_per_day: 1 } });
    await takeTokens(app.t.db, clinic, clinic.doctors['Dr. Ramesh Kumar'], THURSDAY, [3], CALLER);
    const { words: heard, end } = await phoneCall(clinic, ['1', '1', '']);
    expect(heard[2]).toBe('This phone number already has the most bookings allowed for that day. Please hold while we connect you to the reception.');
    expect(end).toEqual({ type: 'connect', to: ['+919800000099'] });
    expect(await appointments(clinic)).toHaveLength(1);
  });
});

describe('the Connect answer', () => {
  const standard = (number: string) => ({ destination: { numbers: [number] }, max_ringing_duration: 45 });

  it("gives the reception number in the format of Exotel's standard Connect applet (dynamic URL)", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { receptionPhone: '+919800000042' });
    const call = { callSid: newCallSid(), from: CALLER, to: clinic.exophone };
    await request(app.handler, call, 'menu');
    const res = await request(app.handler, call, 'connect');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual(standard('+919800000042'));
  });

  it('still connects after booking is switched off, and answers 404 once the clinic has no reception number', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { receptionPhone: '+919800000042' });
    const call = { callSid: newCallSid(), from: CALLER, to: clinic.exophone };
    await request(app.handler, call, 'menu');
    await app.t.db.query(`UPDATE businesses SET booking_enabled = false WHERE id = $1`, [clinic.businessId]);
    expect(await (await request(app.handler, call, 'connect')).json()).toEqual(standard('+919800000042'));
    // No number to give: Exotel tries the Fallback URL, then takes the "We didn't dial anyone" branch.
    await app.t.db.query(`UPDATE businesses SET reception_phone = NULL WHERE id = $1`, [clinic.businessId]);
    const none = await request(app.handler, call, 'connect');
    expect(none.status).toBe(404);
    expect(await none.json()).toEqual({ error: { code: 'not_found', message: 'Not found.' } });
  });

  it('is dialled by the call runner only in that format, with E.164 numbers, as Exotel documents', async () => {
    // The greeting fails, so the failure branch goes straight to Connect, which answers `body`.
    const connectAnswer = async (status: number, body: string) =>
      (
        await runCall({
          request: async (step) => (step === 'connect' ? new Response(body, { status, headers: { 'Content-Type': 'application/json' } }) : new Response(null, { status: 500 })),
          press: async () => null,
        }, { flows: DESIGN_FLOWS })
      ).at(-1);
    expect(await connectAnswer(200, JSON.stringify(standard('+919800000042')))).toEqual({ type: 'connect', to: ['+919800000042'] });
    const notDialled = [
      '{"destination":[{"contact_uri":"+919800000042"}],"max_ringing_duration":45}', // "CCM Programmable Connect (Beta)" format
      '{"destination":{"numbers":[]}}',
      '{"destination":{"numbers":["09800000042"]}}',
      '{"destination":{"numbers":"+919800000042"}}',
      'not json',
    ];
    for (const body of notDialled) expect(await connectAnswer(200, body), body).toEqual({ type: 'hangup', reason: 'no_reception' });
    expect(await connectAnswer(404, '{"error":{"code":"not_found","message":"Not found."}}')).toEqual({ type: 'hangup', reason: 'no_reception' });
  });
});

/**
 * The call runner's Passthrus, against a scripted Exotel instead of the API: a synchronous Passthru takes its
 * first branch on 200 and its second on any other answer, as Exotel's editor says ("If the url returns
 * anything else.. Like 404 Not found or 302 found", seen on the live dashboard on 10 Dec 2026). What Exotel
 * does when a Passthru never answers is unverified, so the runner doesn't model it (the Gathers' and the
 * Connect's failures, which Exotel documents, are in 'the flows as set up in Exotel'). These use DESIGN_FLOWS.
 */
describe("a Passthru's two branches, as Exotel takes them", () => {
  const GATHERS: ExotelStep[] = ['menu', 'doctors', 'offer', 'booked'];

  /** The steps Exotel would ask for, in order: each Gather answers a menu (key 1 is pressed), each Passthru `answers[step]` (200 if absent). */
  async function route(answers: Partial<Record<ExotelStep, number>>) {
    const steps: ExotelStep[] = [];
    const events = await runCall(
      {
        request: async (step) => {
          steps.push(step);
          if (step === 'connect') return Response.json({ destination: { numbers: ['+919800000101'] } });
          if (GATHERS.includes(step)) return Response.json({ gather_prompt: { text: step }, max_input_digits: 1, repeat_menu: 0 });
          return new Response(null, { status: answers[step] ?? 200 });
        },
        press: async () => '1',
      },
      { maxApplets: 12, flows: DESIGN_FLOWS },
    );
    return { steps, events };
  }
  const after = (steps: ExotelStep[], step: ExotelStep) => steps[steps.indexOf(step) + 1];

  it('takes the first branch on 200, and the second on 302, 404, 500 or any other answer, keeping the status in the transcript', async () => {
    const first = { language: 'doctors', doctor: 'offer', choice: 'booked' } as const;
    const second = { language: 'offer', doctor: 'reception', choice: 'reception' } as const;
    for (const step of ['language', 'doctor', 'choice'] as const) {
      expect(after((await route({})).steps, step), `${step} 200`).toBe(first[step]);
      for (const status of [302, 404, 500, 503]) {
        const { steps, events } = await route({ [step]: status });
        expect(after(steps, step), `${step} ${status}`).toBe(second[step]);
        expect(events).toContainEqual({ type: 'branch', step, status });
        expect(events.filter((e) => e.type === 'failed'), `${step} ${status}`).toEqual([]);
      }
    }
  });

  it('sends a reception check that answers anything but 200 back to the start of its flow, never to the Connect', async () => {
    expect(after((await route({ doctor: 302 })).steps, 'reception')).toBe('connect');
    for (const status of [302, 404, 500]) {
      expect(after((await route({ doctor: 302, reception: status })).steps, 'reception'), `doctors flow ${status}`).toBe('doctors');
      expect(after((await route({ choice: 302, reception: status })).steps, 'reception'), `tokens flow ${status}`).toBe('offer');
    }
  });

  it('goes on after the async call-end step whatever it answers, and hangs up', async () => {
    for (const status of [200, 302, 404, 500]) {
      const { events } = await route({ 'call-end': status });
      expect(events.slice(-2)).toEqual([
        { type: 'branch', step: 'call-end', status },
        { type: 'hangup', reason: 'flow_end' },
      ]);
    }
  });

  it("doesn't guess what Exotel does when a Passthru's URL never answers: the run ends with that error", async () => {
    const noAnswer = new Error('no answer in time (test)');
    const run = runCall({
      request: async (step) => {
        if (step === 'language') throw noAnswer;
        return Response.json({ gather_prompt: { text: step }, max_input_digits: 1, repeat_menu: 0 });
      },
      press: async () => '1',
    }, { flows: DESIGN_FLOWS });
    await expect(run).rejects.toBe(noAnswer);
  });

  it('leaves Gather and Connect failures as they were: a failed Gather goes to the Connect, a failed Connect dials nobody', async () => {
    const run = (failing: ExotelStep, status: number) =>
      runCall({
        request: async (step) => {
          if (step === failing) return new Response(null, { status });
          if (step === 'connect') return Response.json({ destination: { numbers: ['+919800000101'] } });
          return GATHERS.includes(step) ? Response.json({ gather_prompt: { text: step }, max_input_digits: 1, repeat_menu: 0 }) : new Response(null, { status: 200 });
        },
        press: async () => '1',
      }, { flows: DESIGN_FLOWS });
    expect(await run('offer', 500)).toEqual(
      expect.arrayContaining([
        { type: 'failed', step: 'offer', status: 500 },
        { type: 'connect', to: ['+919800000101'] },
      ]),
    );
    expect((await run('offer', 404)).at(-1)).toEqual({ type: 'connect', to: ['+919800000101'] });
    // A Connect that answers 302 or an error dials nobody.
    const reachConnect = async (status: number) =>
      (
        await runCall({
          request: async (step) => {
            if (step === 'connect') return new Response(null, { status });
            if (step === 'doctor') return new Response(null, { status: 302 });
            return GATHERS.includes(step) ? Response.json({ gather_prompt: { text: step }, max_input_digits: 1, repeat_menu: 0 }) : new Response(null, { status: 200 });
          },
          press: async () => '1',
        }, { flows: DESIGN_FLOWS })
      ).at(-1);
    for (const status of [302, 404, 500]) expect(await reachConnect(status)).toEqual({ type: 'hangup', reason: 'no_reception' });
  });
});

/**
 * The flows as set up in Exotel (call-flow.ts, FlowSetup). The live flows (as last seen, 10 Dec 2026) hang up on every
 * failure, and only the greeting retries; the runbook's options lead failures to the reception. What Exotel documents
 * is acted out for every setup: a Gather's or the Connect's URL fails on any answer but 200, on no answer within 5
 * seconds, or on an answer it can't use, and its Fallback URL, where there is one, is asked once more. What it doesn't
 * document (a Passthru that never answers) is never guessed.
 */
describe('the flows as set up in Exotel', () => {
  const GATHERS: ExotelStep[] = ['menu', 'doctors', 'offer', 'booked'];
  const RECEPTION = ['+919800000101'];
  type Scripted = number | 'no_answer' | 'invalid';

  /**
   * A call against a scripted Exotel: `answers[step]` gives that step's answers in turn (a status, 'no_answer' for a
   * request that never answers, 'invalid' for a 200 Exotel can't use); past its script, each step answers as it should
   * (a menu, 200, or the reception's number). Keys 1, 1, 1 and none: a doctor, a token, and the read-back.
   */
  async function scripted(
    flows: FlowSetup,
    answers: Partial<Record<ExotelStep, Scripted[]>>,
    options: { keys?: string[]; reception?: ReceptionOutcome; assume?: { passthruNoAnswer?: 'second_branch' } } = {},
  ) {
    const asked: ExotelStep[] = [];
    const keys = [...(options.keys ?? ['1', '1', '1', ''])];
    const events = await runCall(
      {
        request: async (step) => {
          asked.push(step);
          const answer = answers[step]?.shift();
          if (answer === 'no_answer') throw new Error(`no answer from ${step} (test)`);
          if (answer === 'invalid') return new Response('not json', { status: 200 });
          if (answer !== undefined) return new Response(null, { status: answer });
          if (step === 'connect') return Response.json({ destination: { numbers: RECEPTION } });
          if (GATHERS.includes(step)) return Response.json({ gather_prompt: { text: step }, max_input_digits: 1, repeat_menu: 0 });
          return new Response(null, { status: 200 });
        },
        press: async () => (keys.length ? keys.shift()! : null),
        reception: options.reception && (async () => options.reception!),
      },
      { flows, ...(options.assume ? { assume: options.assume } : {}) },
    );
    return { asked, events };
  }
  const count = (asked: ExotelStep[], step: ExotelStep) => asked.filter((s) => s === step).length;

  it('hangs up when a Gather fails in the live flows, asking only the greeting a second time', async () => {
    for (const step of ['doctors', 'offer', 'booked'] as const) {
      const { asked, events } = await scripted(LIVE_FLOWS, { [step]: [500] });
      expect(events.slice(-2), step).toEqual([
        { type: 'failed', step, status: 500 },
        { type: 'hangup', reason: 'gather_failed' },
      ]);
      expect(count(asked, step), step).toBe(1);
      expect(asked, step).not.toContain('connect');
    }
    const once = await scripted(LIVE_FLOWS, { menu: [503] });
    expect(once.events[0]).toEqual({ type: 'fallback', step: 'menu', status: 503 });
    expect(once.events.at(-1)).toEqual({ type: 'hangup', reason: 'flow_end' });
    const twice = await scripted(LIVE_FLOWS, { menu: [503, 404] });
    expect(twice.events).toEqual([
      { type: 'fallback', step: 'menu', status: 503 },
      { type: 'failed', step: 'menu', status: 404 },
      { type: 'hangup', reason: 'gather_failed' },
    ]);
  });

  it("leads a Gather's failure to a Connect of its own in option A, and retries every Gather once first in the recommended flows", async () => {
    const a = await scripted(OPTION_A_FLOWS, { offer: [500] });
    expect(a.events.slice(-2)).toEqual([
      { type: 'failed', step: 'offer', status: 500 },
      { type: 'connect', to: RECEPTION },
    ]);
    const retried = await scripted(RECOMMENDED_FLOWS, { offer: [500] });
    expect(retried.events).toContainEqual({ type: 'fallback', step: 'offer', status: 500 });
    expect(retried.events.at(-1)).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(count(retried.asked, 'offer')).toBe(2);
    const failedTwice = await scripted(RECOMMENDED_FLOWS, { offer: [500, 'no_answer'] });
    expect(failedTwice.events.slice(-3)).toEqual([
      { type: 'fallback', step: 'offer', status: 500 },
      { type: 'failed', step: 'offer', status: 'no_answer' },
      { type: 'connect', to: RECEPTION },
    ]);
  });

  it("takes a Gather that never answers, or answers something Exotel can't use, as failed, as Exotel documents", async () => {
    for (const status of ['no_answer', 'invalid'] as const) {
      const { events } = await scripted(DESIGN_FLOWS, { doctors: [status] });
      expect(events.slice(-2), status).toEqual([
        { type: 'failed', step: 'doctors', status },
        { type: 'connect', to: RECEPTION },
      ]);
    }
  });

  it("asks the Connect's Fallback URL once where it has one, then plays the flow's own message or hangs up", async () => {
    // 2 at the doctor menu is not a doctor here (the doctor step answers 302), and the reception check puts the call through.
    const toReception = { doctor: [302] as Scripted[] };
    const live = await scripted(LIVE_FLOWS, { ...toReception, connect: [500] }, { keys: ['1', '2'] });
    expect(live.events.at(-1)).toEqual({ type: 'hangup', reason: 'no_reception' });
    expect(count(live.asked, 'connect')).toBe(1);
    const retried = await scripted(RECOMMENDED_FLOWS, { doctor: [302], connect: [500] }, { keys: ['1', '2'] });
    expect(retried.events.slice(-2)).toEqual([
      { type: 'fallback', step: 'connect', status: 500 },
      { type: 'connect', to: RECEPTION },
    ]);
    const message = await scripted(RECOMMENDED_FLOWS, { doctor: [302], connect: [500, 'no_answer'] }, { keys: ['1', '2'] });
    expect(message.events.slice(-3)).toEqual([
      { type: 'fallback', step: 'connect', status: 500 },
      { type: 'message', text: FLOW_MESSAGE },
      { type: 'hangup', reason: 'no_reception' },
    ]);
    // The Connect that option A puts on a Gather's failure retries, and says to call again later.
    const a = await scripted(OPTION_A_FLOWS, { offer: [500], connect: [503, 503] });
    expect(a.events.slice(-4)).toEqual([
      { type: 'failed', step: 'offer', status: 500 },
      { type: 'fallback', step: 'connect', status: 503 },
      { type: 'message', text: FLOW_MESSAGE },
      { type: 'hangup', reason: 'no_reception' },
    ]);
  });

  it('acts out a reception that nobody answers, or a caller who hangs up while it rings, as each setup handles it', async () => {
    for (const flows of [LIVE_FLOWS, OPTION_A_FLOWS, RECOMMENDED_FLOWS, DESIGN_FLOWS]) {
      const message = { hangup: [], sorry: [{ type: 'sorry' }], message: [{ type: 'message', text: FLOW_MESSAGE }] }[flows.receptionConnect.notAnswered];
      const notAnswered = await scripted(flows, { doctor: [302] }, { keys: ['1', '2'], reception: 'not_answered' });
      expect(notAnswered.events.slice(-2 - message.length), flows.name).toEqual([{ type: 'connect', to: RECEPTION }, ...message, { type: 'hangup', reason: 'not_answered' }]);
      const hungUp = await scripted(flows, { doctor: [302] }, { keys: ['1', '2'], reception: 'caller_hung_up' });
      expect(hungUp.events.slice(-2), flows.name).toEqual([
        { type: 'connect', to: RECEPTION },
        { type: 'hangup', reason: 'caller' },
      ]);
    }
    expect(RECOMMENDED_FLOWS.receptionConnect.notAnswered).toBe('message');
    // The live Connects' "If nobody answers" is "Say sorry and hangup" (dashboard, read-only, 16 Dec 2026), not a silent end.
    expect(LIVE_FLOWS.receptionConnect.notAnswered).toBe('sorry');
    expect(OPTION_A_FLOWS.receptionConnect.notAnswered).toBe('sorry');
    expect(DESIGN_FLOWS.receptionConnect.notAnswered).toBe('hangup');
  });

  it("never assumes a branch for a synchronous Passthru that doesn't answer, unless told to, and never waits for the async call-end", async () => {
    await expect(scripted(LIVE_FLOWS, { choice: ['no_answer'] })).rejects.toThrow('no answer from choice (test)');
    const assumed = await scripted(LIVE_FLOWS, { choice: ['no_answer'] }, { assume: { passthruNoAnswer: 'second_branch' } });
    expect(assumed.events).toContainEqual({ type: 'branch', step: 'choice', status: 'no_answer' });
    expect(assumed.asked[assumed.asked.indexOf('choice') + 1]).toBe('reception');
    // Async: Exotel doesn't wait for the answer, so one that never comes changes nothing, with no assumption.
    const asyncEnd = await scripted(LIVE_FLOWS, { 'call-end': ['no_answer'] });
    expect(asyncEnd.events.slice(-2)).toEqual([
      { type: 'branch', step: 'call-end', status: 'no_answer' },
      { type: 'hangup', reason: 'flow_end' },
    ]);
  });

  it('acts out the live flows with the real API: a refused greeting is asked twice and hangs up; option A puts the caller through', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { receptionPhone: '+919800000901' });
    await app.t.db.query(`UPDATE businesses SET booking_enabled = false WHERE id = $1`, [clinic.businessId]);
    const live = await phoneCall(clinic, [], { flows: LIVE_FLOWS, from: '+919845092001' });
    expect(live.events).toEqual([
      { type: 'fallback', step: 'menu', status: 404 },
      { type: 'failed', step: 'menu', status: 404 },
      { type: 'hangup', reason: 'gather_failed' },
    ]);
    const a = await phoneCall(clinic, [], { flows: OPTION_A_FLOWS, from: '+919845092002' });
    expect(a.events).toEqual([
      { type: 'fallback', step: 'menu', status: 404 },
      { type: 'failed', step: 'menu', status: 404 },
      { type: 'connect', to: ['+919800000901'] },
    ]);
  });

  it('reads back a booking whose answer is lost in the live flows too, booking it once', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    let lost = false;
    // The booking choice saves the booking, and its answer is lost: Exotel gets 502.
    const losing: ApiHandler = async (req, meta) => {
      const res = await app.handler(req, meta);
      if (lost || !new URL(req.url).pathname.endsWith('/choice') || res.status !== 200) return res;
      lost = true;
      return new Response(null, { status: 502 });
    };
    const call = await phoneCall(clinic, ['1', '1', '', ''], { handler: losing, flows: LIVE_FLOWS, from: '+919845092003' });
    expect(call.events.filter((e) => e.type === 'branch').map((e) => `${e.step} ${e.status}`)).toEqual(['language 302', 'choice 502', 'reception 302', 'choice 200', 'call-end 200']);
    expect(call.words.slice(2)).toEqual([expect.stringMatching(/^Your token with Doctor Ramesh Kumar/), expect.stringMatching(/^Your token with Doctor Ramesh Kumar/)]);
    expect(call.end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, status: 'booked', phone: '+919845092003' })]);
  });
});

/**
 * When automated booking fails (docs/ARCHITECTURE.md): with every Gather's URL-failure branch on the
 * Connect, as DESIGN_FLOWS models the flows, a caller reaches their own clinic's reception or nobody,
 * never another clinic's. These tests hold the API to that; whether the live Exotel flows are built this
 * way is a separate, manual check (the runbook).
 */
describe('when automated booking fails', () => {
  const standard = (number: string) => ({ destination: { numbers: [number] }, max_ringing_duration: 45 });
  const callTo = (clinic: TestClinic, from = CALLER) => ({ callSid: newCallSid(), from, to: clinic.exophone });
  const A_RECEPTION = '+919800000101';
  const B_RECEPTION = '+919800000202';

  /** Two clinics, each with its own reception and two doctors (so a call goes through every step). */
  async function twoClinics() {
    const doctors = [
      { name: 'Dr. Ramesh Kumar', key: 1 },
      { name: 'Dr. Priya Rao', key: 2 },
    ];
    const a = await createClinic(app.t.db, { receptionPhone: A_RECEPTION, doctors });
    const b = await createClinic(app.t.db, { receptionPhone: B_RECEPTION, doctors });
    return { a, b };
  }

  /** What `fn` logged with console.warn and console.error, without printing it. */
  async function logsOf(fn: () => Promise<unknown>): Promise<string> {
    const lines: string[] = [];
    const original = { warn: console.warn, error: console.error };
    console.warn = console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    try {
      await fn();
    } finally {
      Object.assign(console, original);
    }
    return lines.join('\n');
  }

  /** The API, except that `step` answers `status` the first `times` times it is asked (every time by default). */
  function failingStep(step: ExotelStep, status = 500, times = Infinity): ApiHandler {
    let left = times;
    return async (req, meta) => (new URL(req.url).pathname.endsWith(`/${step}`) && left-- > 0 ? new Response(null, { status }) : app.handler(req, meta));
  }

  /** Each Passthru's answer, in order: "<step> <status>". */
  const branches = (events: CallEvent[]) => events.flatMap((e) => (e.type === 'branch' ? [`${e.step} ${e.status}`] : []));

  it("puts a caller the greeting turns away through to their own clinic's reception, storing nothing about the call", async () => {
    clock = ist('2026-10-15 18:05');
    const { a, b } = await twoClinics();
    await app.t.db.query(`UPDATE businesses SET booking_enabled = false WHERE id = $1`, [a.businessId]);
    // Booking switched off at A: the greeting answers 404, and the failure branch's Connect reaches A's reception.
    const off = await phoneCall(a, ['']);
    expect(off.events[0]).toEqual({ type: 'failed', step: 'menu', status: 404 });
    expect(off.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    // A hidden caller number at B, where booking is on: it can't book, and reaches B's reception.
    const hidden = await phoneCall(b, [''], { from: '' });
    expect(hidden.events[0]).toEqual({ type: 'failed', step: 'menu', status: 404 });
    expect(hidden.end).toEqual({ type: 'connect', to: [B_RECEPTION] });
    const kept = await app.t.db.query(`SELECT 1 FROM call_sessions WHERE call_sid = ANY($1)`, [[off.call.callSid, hidden.call.callSid]]);
    expect(kept.rowCount).toBe(0);
  });

  it("puts the caller through to their own clinic's reception when the greeting fails before the call has its state", async () => {
    clock = ist('2026-10-15 18:05');
    const { a } = await twoClinics();
    // The greeting fails (a 500 here: a slow voice, a lost connection); the API still answers the Connect.
    const failingGreeting: ApiHandler = async (req, meta) => (new URL(req.url).pathname.endsWith('/menu') ? new Response(null, { status: 500 }) : app.handler(req, meta));
    const call = await phoneCall(a, [''], { handler: failingGreeting });
    expect(call.events[0]).toEqual({ type: 'failed', step: 'menu', status: 500 });
    expect(call.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
  });

  it('serves no new call for a deactivated clinic, but still puts a caller already in its menu through', async () => {
    clock = ist('2026-10-15 18:05');
    const { a } = await twoClinics();
    const inMenu = callTo(a);
    expect((await request(app.handler, inMenu, 'menu')).status).toBe(200);
    await app.t.db.query(`UPDATE businesses SET deactivated_at = $2 WHERE id = $1`, [a.businessId, clock]);
    // A new call: turned away at the greeting, and the Connect has nobody to give (Exotel's "We didn't dial anyone").
    expect((await phoneCall(a, [''])).end).toEqual({ type: 'hangup', reason: 'no_reception' });
    // The call that began before the clinic was deactivated still reaches A's reception.
    expect(await (await request(app.handler, inMenu, 'connect')).json()).toEqual(standard(A_RECEPTION));
  });

  it('reaches nobody for a number no clinic uses, a call with no readable number or CallSid, or a clinic without a reception number', async () => {
    clock = ist('2026-10-15 18:05');
    const { a } = await twoClinics();
    expect((await request(app.handler, { callSid: newCallSid(), from: CALLER, to: '+918047999998' }, 'connect')).status).toBe(404);
    expect((await request(app.handler, { ...callTo(a), to: '' }, 'connect')).status).toBe(404);
    expect((await request(app.handler, { ...callTo(a), callSid: 'not a call' }, 'connect')).status).toBe(404);
    expect((await request(app.handler, callTo(a), 'connect', null, 'wrong-secret-wrong-secret-wrong-secret')).status).toBe(404);
    await app.t.db.query(`UPDATE businesses SET booking_enabled = false, reception_phone = NULL WHERE id = $1`, [a.businessId]);
    expect((await phoneCall(a, [''])).end).toEqual({ type: 'hangup', reason: 'no_reception' });
  });

  it("never puts a caller through to another clinic's reception, whichever step fails, and however", async () => {
    clock = ist('2026-10-15 18:05');
    const { a, b } = await twoClinics();
    // A call to A that has begun: a Connect naming B's number is refused, as every other step is.
    const begun = callTo(a);
    await request(app.handler, begun, 'menu');
    expect((await request(app.handler, { ...begun, to: b.exophone }, 'connect')).status).toBe(404);
    // A caller to A who books (English, doctor 1, 1) or asks for the reception (9 at the offer, twice),
    // while one step answers 404 or 500 every time it is asked. A failed Gather puts them through to A's
    // reception; a failed Passthru takes Exotel's second branch and the call goes on, until it connects or the
    // caller hangs up. Either way they reach A's reception or nobody, never B's.
    let n = 0;
    for (const step of EXOTEL_STEPS.filter((s) => s !== 'connect')) {
      for (const status of [404, 500]) {
        for (const keys of [['1', '1', '1', ''], ['1', '1', '9', '9']]) {
          const label = `${step} ${status} ${keys.join('')}`;
          const call = await phoneCall(a, keys, { handler: failingStep(step, status), from: `+91984510${String(++n).padStart(4, '0')}` });
          const connects = call.events.filter((e) => e.type === 'connect');
          expect(connects.every((e) => e.type === 'connect' && e.to.length === 1 && e.to[0] === A_RECEPTION), label).toBe(true);
          if (call.events.some((e) => e.type === 'failed')) expect(call.end, label).toEqual({ type: 'connect', to: [A_RECEPTION] });
        }
      }
    }
    expect(await appointments(b)).toEqual([]);
  });

  // F2: the language step fails, and Exotel's second branch takes the caller to the tokens with no doctor and
  // no language stored. "No free tokens" would be untrue there: no doctor's tokens were ever looked at.
  const NO_FREE_TOKENS = /no free tokens/i;
  /** The language step answers `status`, or fails as a database outage would (the API answers 500). */
  function languageFails(how: 404 | 500 | 'database_down'): ApiHandler {
    if (how !== 'database_down') return failingStep('language', how);
    const unreachable = () => Promise.reject(new Error('connect ECONNREFUSED (test: the database is down for a moment)'));
    const down = createApp({ ...app.deps, db: { ...app.t.db, query: unreachable, transaction: unreachable } as Database });
    return async (req, meta) => (new URL(req.url).pathname.endsWith('/language') ? down(req, meta) : app.handler(req, meta));
  }
  const doctorOfCall = async (callSid: string) =>
    (await app.t.db.query<{ doctor_id: string | null }>(`SELECT doctor_id FROM call_sessions WHERE call_sid = $1`, [callSid])).rows[0].doctor_id;
  /** How many booking SMS the clinic has recorded (waiting, sent or failed). */
  const smsRecorded = async (clinic: TestClinic) =>
    (await app.t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sms_messages WHERE business_id = $1`, [clinic.businessId])).rows[0].n;
  const sayAt = (events: CallEvent[], step: ExotelStep) => events.filter((e): e is Extract<CallEvent, { type: 'say' }> => e.type === 'say' && e.step === step);
  const RECEPTION_MESSAGE_EN = "Sorry, we didn't get your choice. Please hold while we connect you to the reception.";

  it("chooses a single-doctor clinic's only doctor when the language step fails, offers a real token and books it once (F2)", async () => {
    for (const how of [500, 404, 'database_down'] as const) {
      clock = ist('2026-10-15 18:05');
      const clinic = await createClinic(app.t.db, { receptionPhone: '+919800000303' }); // one doctor
      const from = `+9198450200${how === 'database_down' ? '00' : String(how).slice(0, 2)}`;
      // Kannada chosen at the greeting; the language step fails, so it stores nothing; 1 books the offer.
      let call: Awaited<ReturnType<typeof phoneCall>> | undefined;
      await logsOf(async () => (call = await phoneCall(clinic, ['2', '1', ''], { handler: languageFails(how), from })));
      expect(branches(call!.events), String(how)).toEqual([`language ${how === 'database_down' ? 500 : how}`, 'choice 200', 'call-end 200']);
      expect(call!.words[1], String(how)).toMatch(/^For Doctor .+?, the next available token is number 18, today/); // its tokens, looked at
      expect(call!.words.filter((w) => NO_FREE_TOKENS.test(w))).toEqual([]);
      expect(call!.words[2]).toMatch(/^Your token with Doctor .+? is booked\. Token number 18,/);
      expect(await doctorOfCall(call!.call.callSid)).toBe(clinic.doctors['Dr. Ramesh Kumar']);
      await app.settle();
      // The call went on in English, the menu's default when no choice comes through (no choice is claimed).
      expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', token: 18, phone: from, language: 'en', status: 'booked' })]);
      expect(app.sms.to(from)).toHaveLength(1);
      expect(await smsRecorded(clinic)).toBe(1);
    }
  });

  it("offers no token when the language step fails at a clinic with several doctors: says so in every language and puts the caller through to their own reception (F2)", async () => {
    const expected = (languages: ('en' | 'kn' | 'hi')[]) => languages.flatMap((l) => noChoicePrompt([l]).parts.map((part) => `${l}: ${part}`));
    for (const how of [500, 404, 'database_down'] as const) {
      for (const keys of [['2', ''], ['2', '1'], ['2', '2'], ['1', '9']]) {
        clock = ist('2026-10-15 18:05');
        const { a, b } = await twoClinics();
        const label = `${how} ${keys.join('')}`;
        let call: Awaited<ReturnType<typeof phoneCall>> | undefined;
        await logsOf(async () => (call = await phoneCall(a, keys, { handler: languageFails(how) })));
        expect(branches(call!.events), label).toEqual([`language ${how === 'database_down' ? 500 : how}`, 'choice 302', 'reception 200']);
        // Where the offer would be: that the choice didn't get through, and the reception, in each greeting language.
        const said = call!.events.filter((e): e is Extract<CallEvent, { type: 'say' }> => e.type === 'say');
        expect(said.map((e) => e.step), label).toEqual(['menu', 'offer']);
        expect(await listen(said[1].audioUrl!), label).toEqual(expected(['en', 'kn', 'hi']));
        expect(call!.words.filter((w) => NO_FREE_TOKENS.test(w) || /next available token/.test(w)), label).toEqual([]);
        // No doctor chosen for the caller, no offer kept, nothing booked whatever they press; A's reception only.
        expect(await doctorOfCall(call!.call.callSid), label).toBeNull();
        expect(call!.end, label).toEqual({ type: 'connect', to: [A_RECEPTION] });
        expect(await appointments(a), label).toEqual([]);
        expect(await appointments(b), label).toEqual([]);
        expect(await smsRecorded(a), label).toBe(0);
      }
    }
  });

  it('keeps a Kannada or Hindi choice the language step stored before its answer was lost (F2)', async () => {
    clock = ist('2026-10-15 18:05');
    // The language step stores the choice, then its answer never reaches Exotel (simulated: a 500 sent once it was made).
    const lostLanguageAnswer: ApiHandler = async (req, meta) => {
      const res = await app.handler(req, meta);
      return new URL(req.url).pathname.endsWith('/language') ? new Response(null, { status: 500 }) : res;
    };
    // Several doctors: the reception message in the caller's own language only.
    const { a } = await twoClinics();
    const several = await phoneCall(a, ['2', ''], { handler: lostLanguageAnswer });
    const severalSaid = several.events.filter((e): e is Extract<CallEvent, { type: 'say' }> => e.type === 'say');
    expect(await listen(severalSaid[1].audioUrl!)).toEqual(noChoicePrompt(['kn']).parts.map((part) => `kn: ${part}`));
    expect(several.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    // One doctor: the language step also chose the doctor, so the call goes on in Hindi as if nothing happened.
    const single = await createClinic(app.t.db);
    const one = await phoneCall(single, ['3', '1', ''], { handler: lostLanguageAnswer, from: '+919845020301' });
    expect(branches(one.events)).toEqual(['language 500', 'choice 200', 'call-end 200']);
    expect(await appointments(single)).toEqual([expect.objectContaining({ token: 18, language: 'hi', status: 'booked' })]);
  });

  it('books nothing on keys pressed during the reception message, however often Exotel comes back to the offer (F2)', async () => {
    clock = ist('2026-10-15 18:05');
    const { a } = await twoClinics();
    // The language step fails every time, and the first reception check fails too, which sends the caller
    // back to the offer (F3's path); they press 1 each time.
    let receptionFailures = 1;
    const handler: ApiHandler = async (req, meta) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith('/language')) return new Response(null, { status: 500 });
      if (path.endsWith('/reception') && receptionFailures-- > 0) return new Response(null, { status: 500 });
      return app.handler(req, meta);
    };
    let call: Awaited<ReturnType<typeof phoneCall>> | undefined;
    await logsOf(async () => (call = await phoneCall(a, ['2', '1', '1', '1'], { handler })));
    expect(branches(call!.events)).toEqual(['language 500', 'choice 302', 'reception 500', 'choice 302', 'reception 200']);
    const atOffer = sayAt(call!.events, 'offer');
    expect(atOffer).toHaveLength(2);
    // The reception message, then, once the failed reception check has brought the caller back, the hold
    // message before the second attempt (F3): never a token.
    expect(await listen(atOffer[1].audioUrl!)).toEqual(['en: Please hold while we connect you to the reception.']);
    expect(call!.words.filter((w) => NO_FREE_TOKENS.test(w) || /next available token/.test(w))).toEqual([]);
    expect(await doctorOfCall(call!.call.callSid)).toBeNull();
    expect(call!.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await appointments(a)).toEqual([]);
    expect(await smsRecorded(a)).toBe(0);
  });

  it("says the reception message with Exotel's English text-to-speech when Google can't speak it or isn't set up, and books nothing (F2)", async () => {
    clock = ist('2026-10-15 18:05');
    // Google goes down while the caller hears the three-language greeting; the language step fails.
    const { a } = await twoClinics();
    let call: Awaited<ReturnType<typeof phoneCall>> | undefined;
    let logged = '';
    try {
      logged = await logsOf(async () => {
        call = await phoneCall(a, ['2', '1'], { handler: languageFails(500), beforePress: async (_prompt, step) => void (step === 'menu' && app.tts.failAll()) });
      });
    } finally {
      app.tts.restore();
    }
    expect(sayAt(call!.events, 'menu')[0].audioUrl).toMatch(/^https:\/\/kartha\.test\/api\/voice\//);
    expect(sayAt(call!.events, 'offer').map((e) => [e.text, e.audioUrl])).toEqual([[RECEPTION_MESSAGE_EN, undefined]]);
    expect(logged).toContain('the reception message could not be spoken in every language');
    expect(call!.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await appointments(a)).toEqual([]);

    // Without Google set up, the greeting offered English only, and the message is English text-to-speech.
    const english = app.withConfig({ booking: { ...app.config.booking, voice: null, voiceMissing: ['GOOGLE_TTS_API_KEY'] } });
    const failing: ApiHandler = async (req, meta) => (new URL(req.url).pathname.endsWith('/language') ? new Response(null, { status: 500 }) : english(req, meta));
    const sent = app.tts.requests.length;
    const { b } = await twoClinics();
    await logsOf(async () => (call = await phoneCall(b, ['', '1'], { handler: failing })));
    expect(sayAt(call!.events, 'offer').map((e) => [e.text, e.audioUrl])).toEqual([[RECEPTION_MESSAGE_EN, undefined]]);
    expect(call!.end).toEqual({ type: 'connect', to: [B_RECEPTION] });
    expect(await appointments(b)).toEqual([]);
    expect(app.tts.requests.length).toBe(sent);
  });

  it("says there are no free tokens after a failed language step only once the only doctor's tokens were looked up (F2)", async () => {
    clock = ist('2026-10-15 19:50'); // today's last token has gone, and the clinic books one day ahead
    const clinic = await createClinic(app.t.db, { receptionPhone: '+919800000304', settings: { booking_days: 1 } });
    let call: Awaited<ReturnType<typeof phoneCall>> | undefined;
    await logsOf(async () => (call = await phoneCall(clinic, ['1', '9'], { handler: languageFails(500) })));
    // The doctor is chosen first, then their tokens are searched: none is free, so saying so is true.
    expect(await doctorOfCall(call!.call.callSid)).toBe(clinic.doctors['Dr. Ramesh Kumar']);
    expect(call!.words[1]).toBe('Sorry, there are no free tokens with Doctor Ramesh Kumar, General physician, right now. Press 9 to talk to the reception.');
    expect(call!.end).toEqual({ type: 'connect', to: ['+919800000304'] });
    expect(await appointments(clinic)).toEqual([]);
  });

  it('sends a caller whose doctor choice fails through the reception check and back to the doctor menu, where they choose again', async () => {
    clock = ist('2026-10-15 18:05');
    const { a } = await twoClinics();
    const call = await phoneCall(a, ['1', '2', '2', '1', ''], { handler: failingStep('doctor', 404, 1) });
    expect(branches(call.events)).toEqual(['language 200', 'doctor 404', 'reception 302', 'doctor 200', 'choice 200', 'call-end 200']);
    expect(call.words[2]).toBe(call.words[1]); // the doctor menu again, as it was
    expect(call.end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(await appointments(a)).toEqual([expect.objectContaining({ doctor: 'Dr. Priya Rao', status: 'booked' })]);
  });

  it('sends a caller whose booking choice fails through the reception check and back to the same offer, and books once', async () => {
    clock = ist('2026-10-15 18:05');
    const { a } = await twoClinics();
    const call = await phoneCall(a, ['1', '1', '1', '1', ''], { handler: failingStep('choice', 500, 1) });
    expect(branches(call.events)).toEqual(['language 200', 'doctor 200', 'choice 500', 'reception 302', 'choice 200', 'call-end 200']);
    expect(call.words[3]).toBe(call.words[2]); // the same token offered again
    expect(await appointments(a)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', status: 'booked' })]);
  });

  it('logs why the greeting turned a call away, and a Connect made without menu state, never with the caller’s number', async () => {
    clock = ist('2026-10-15 18:05');
    const { a } = await twoClinics();
    await app.t.db.query(`UPDATE businesses SET booking_enabled = false WHERE id = $1`, [a.businessId]);
    const logged = await logsOf(async () => {
      await phoneCall(a, ['']);
      await request(app.handler, { callSid: newCallSid(), from: CALLER, to: '+918047999998' }, 'menu');
    });
    expect(logged).toContain(`greeting refused (booking_off) for clinic ${a.businessId}`);
    expect(logged).toContain(`put through to clinic ${a.businessId}'s reception without menu state`);
    expect(logged).toContain('greeting refused (unknown_number) for ExoPhone +91 ••••••9998');
    for (const secret of [CALLER.slice(3), '8047999998', A_RECEPTION.slice(3), EXOTEL_SECRET]) expect(logged).not.toContain(secret);
  });

  it('reaches no reception while the database is down: a shared flow cannot tell the clinics apart without it', async () => {
    clock = ist('2026-10-15 18:05');
    const { a } = await twoClinics();
    const unreachable = () => Promise.reject(new Error('connect ECONNREFUSED (test: the database is down)'));
    const down: Database = { ...app.t.db, query: unreachable, transaction: unreachable };
    const handler = createApp({ ...app.deps, db: down });
    let call: Awaited<ReturnType<typeof phoneCall>> | undefined;
    const logged = await logsOf(async () => (call = await phoneCall(a, [''], { handler })));
    // The greeting fails, and so does the Connect its failure branch asks: Exotel's "We didn't dial anyone".
    // Only a failure branch built per clinic in Exotel can put this call through (docs/ARCHITECTURE.md).
    expect(call!.events).toEqual([
      { type: 'failed', step: 'menu', status: 500 },
      { type: 'hangup', reason: 'no_reception' },
    ]);
    expect(logged).toContain('/api/exotel/[secret]/menu failed');
    expect(logged).not.toContain(EXOTEL_SECRET);
  });
});

/**
 * A booking whose answer never reaches Exotel (F4, docs/ARCHITECTURE.md). The API saves the booking, but
 * Exotel doesn't get the 200. Here that is **simulated**: the real answer is made, then a 500 is sent in its
 * place, which takes the Passthru's second branch as Exotel's live dashboard shows (F1). An answer that
 * never comes at all (a timeout) is a different case: what Exotel does then is unverified, and these tests
 * don't stand for it.
 */
describe('a booking whose answer is lost on its way to Exotel', () => {
  const READ_BACK_18 = /^Your token with Doctor .+? is booked\. Token number 18, today, Thursday 15 October, from 6:15 to 6:30 PM\./;

  /** The API, except that its first `times` answers to `choice` are replaced by a 500 once made (whatever they saved stays saved). */
  function losingChoice(times = 1): ApiHandler {
    let left = times;
    return async (req, meta) => {
      const res = await app.handler(req, meta);
      return new URL(req.url).pathname.endsWith('/choice') && left-- > 0 ? new Response(null, { status: 500 }) : res;
    };
  }
  const branches = (events: CallEvent[]) => events.flatMap((e) => (e.type === 'branch' ? [`${e.step} ${e.status}`] : []));
  const offeredAnotherToken = (words: string[]) => words.filter((w) => /the next available token is number (?!18,)/i.test(w));
  /** The words of a Gather's answer, as the caller hears them. */
  const heardFrom = async (res: Response) => {
    const { gather_prompt: prompt } = (await res.json()) as GatherAnswer;
    return wordsHeard(app, { text: prompt.text, audioUrl: prompt.audio_url });
  };

  it('reads the booking back instead of offering the next token, with one booking and one SMS', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const from = '+919845000201';
    // 1 at the offer books token 18; its 200 is lost, so Exotel goes to the reception check and back to the offer.
    const call = await phoneCall(clinic, ['1', '1', '', ''], { handler: losingChoice(), from });
    expect(branches(call.events)).toEqual(['language 302', 'choice 500', 'reception 302', 'choice 200', 'call-end 200']);
    expect(call.words[1]).toMatch(/^For Doctor .+?, the next available token is number 18,/);
    expect(offeredAnotherToken(call.words)).toEqual([]);
    expect(call.words[2]).toMatch(READ_BACK_18); // where the offer was: the booking the call already has
    expect(call.words[3]).toBe(call.words[2]); // the read-back step, as after any booking
    expect(call.end).toEqual({ type: 'hangup', reason: 'flow_end' });
    await app.settle();
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, phone: from, status: 'booked', call_sid: call.call.callSid })]);
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('stays on the same booking however many times its answer is lost', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const from = '+919845000202';
    const call = await phoneCall(clinic, ['1', '1', '', '', '', ''], { handler: losingChoice(3), from });
    expect(branches(call.events).filter((b) => b === 'choice 500')).toHaveLength(3);
    expect(offeredAnotherToken(call.words)).toEqual([]);
    // After the offer of token 18: three read-backs where offers would have been, then the read-back step.
    expect(call.words.slice(2)).toHaveLength(4);
    for (const words of call.words.slice(2)) expect(words).toMatch(READ_BACK_18);
    await app.settle();
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, phone: from, status: 'booked' })]);
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('answers concurrent retries of the same key press with the one booking, and reads it back when Exotel returns to the offer', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const call = { callSid: newCallSid(), from: '+919845000203', to: clinic.exophone };
    await request(app.handler, call, 'menu');
    expect((await request(app.handler, call, 'language', '1')).status).toBe(302);
    expect(await heardFrom(await request(app.handler, call, 'offer'))).toMatch(/^For Doctor .+?, the next available token is number 18,/);
    const answers = await Promise.all([1, 2, 3, 4].map(() => request(app.handler, call, 'choice', '1')));
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200]);
    // None of the 200s reached Exotel (simulated): it asks the reception check, then the offer again.
    expect((await request(app.handler, call, 'reception')).status).toBe(302);
    expect(await heardFrom(await request(app.handler, call, 'offer'))).toMatch(READ_BACK_18);
    expect((await request(app.handler, call, 'choice', '')).status).toBe(200);
    expect(await heardFrom(await request(app.handler, call, 'booked'))).toMatch(READ_BACK_18);
    app.sms.endCall(call.callSid);
    await app.settle();
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, status: 'booked', call_sid: call.callSid })]);
    expect(app.sms.to(call.from)).toHaveLength(1);
    const recorded = await app.t.db.query(`SELECT 1 FROM sms_messages WHERE business_id = $1`, [clinic.businessId]);
    expect(recorded.rowCount).toBe(1);
  });

  it('lets another call book the next token meanwhile, without touching the first call’s booking', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const [a, b] = ['+919845000204', '+919845000205'];
    let offers = 0;
    let other: Awaited<ReturnType<typeof phoneCall>> | undefined;
    const first = await phoneCall(clinic, ['1', '1', '', ''], {
      handler: losingChoice(),
      from: a,
      // As the first call comes back to the offer, someone else calls and books.
      beforePress: async (_prompt, step) => {
        if (step === 'offer' && ++offers === 2) other = await phoneCall(clinic, ['1', '1', ''], { from: b });
      },
    });
    expect(other!.words[1]).toMatch(/^For Doctor .+?, the next available token is number 19,/);
    expect(first.words[2]).toMatch(READ_BACK_18);
    expect(offeredAnotherToken(first.words)).toEqual([]);
    expect(await appointments(clinic)).toEqual([
      expect.objectContaining({ token: 18, phone: a, call_sid: first.call.callSid }),
      expect.objectContaining({ token: 19, phone: b, call_sid: other!.call.callSid }),
    ]);
  });

  it("finds the booking by CallSid when the call's state didn't record it, and reads it back from the offer and the read-back step", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const call = { callSid: newCallSid(), from: '+919845000207', to: clinic.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '1');
    await request(app.handler, call, 'offer');
    expect((await request(app.handler, call, 'choice', '1')).status).toBe(200);
    // As if the update after the booking was saved had failed: the call's state names no booking.
    await app.t.db.query(`UPDATE call_sessions SET appointment_id = NULL WHERE call_sid = $1`, [call.callSid]);
    expect(await heardFrom(await request(app.handler, call, 'offer'))).toMatch(READ_BACK_18);
    const state = await app.t.db.query<{ booked: boolean }>(`SELECT appointment_id IS NOT NULL AS booked FROM call_sessions WHERE call_sid = $1`, [call.callSid]);
    expect(state.rows[0].booked).toBe(true); // recorded again
    await app.t.db.query(`UPDATE call_sessions SET appointment_id = NULL WHERE call_sid = $1`, [call.callSid]);
    expect((await request(app.handler, call, 'choice', '')).status).toBe(200);
    await app.t.db.query(`UPDATE call_sessions SET appointment_id = NULL WHERE call_sid = $1`, [call.callSid]);
    expect(await heardFrom(await request(app.handler, call, 'booked'))).toMatch(READ_BACK_18);
    app.sms.endCall(call.callSid);
    await app.settle();
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, status: 'booked', call_sid: call.callSid })]);
    expect(app.sms.to(call.from)).toHaveLength(1);
  });

  it('offers the same token again when the booking itself failed (nothing saved), and books it on the next 1', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const from = '+919845000206';
    let failOnce = true;
    // The first choice fails inside its transaction (the appointments table is out of reach), so nothing is saved.
    const handler: ApiHandler = async (req, meta) => {
      if (!new URL(req.url).pathname.endsWith('/choice') || !failOnce) return app.handler(req, meta);
      failOnce = false;
      await app.t.db.query(`ALTER TABLE appointments RENAME TO appointments_out_of_reach`);
      try {
        return await app.handler(req, meta);
      } finally {
        await app.t.db.query(`ALTER TABLE appointments_out_of_reach RENAME TO appointments`);
      }
    };
    const original = console.error;
    console.error = () => {}; // the 500's log line
    let call: Awaited<ReturnType<typeof phoneCall>>;
    try {
      call = await phoneCall(clinic, ['1', '1', '1', ''], { handler, from });
    } finally {
      console.error = original;
    }
    expect(branches(call.events)).toEqual(['language 302', 'choice 500', 'reception 302', 'choice 200', 'call-end 200']);
    expect(call.words[1]).toMatch(/^For Doctor .+?, the next available token is number 18,/);
    expect(call.words[2]).toBe(call.words[1]); // the same token, still free, offered again
    expect(call.words[3]).toMatch(READ_BACK_18);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, phone: from, status: 'booked' })]);
  });
});

/**
 * A reception check that keeps failing (F3, docs/ARCHITECTURE.md). Exotel's second branch sends the caller
 * back to the start of the flow whatever the check answered, and the 20-step limit sits in that same check. The
 * call's reception attempts, counted before each one by the step that makes it, end the loop: one retry, then
 * an apology, then a Gather that fails on purpose, whose URL-failure branch the call runner models as the
 * Connect (the recommended flows; the live ones still hang up there). Failures are simulated, as for F1: an
 * error answered in place of the API, or the API with its database out of reach.
 */
/**
 * A booking made just before the clinic switches phone booking off, or Kartha deactivates it: the booking stands, so
 * the caller hears it read back. Before this, every step after the switch answered 404, and the read-back's failure
 * branch (Hangup in the live flows) ended the call before the caller heard their token. Calls without a booking are
 * turned away as before.
 */
describe('a booking read back after the clinic is switched off', () => {
  const branches = (events: CallEvent[]) => events.flatMap((e) => (e.type === 'branch' ? [`${e.step} ${e.status}`] : []));
  /** The API, except that `change` runs on the database just before the first request for `step`. */
  const changedBefore = (step: ExotelStep, change: () => Promise<unknown>): ApiHandler => {
    let done = false;
    return async (req, meta) => {
      if (!done && new URL(req.url).pathname.endsWith(`/${step}`)) {
        done = true;
        await change();
      }
      return app.handler(req, meta);
    };
  };

  it('reads the booking back when booking is switched off, or the clinic deactivated, between the booking and the read-back', async () => {
    for (const how of ['booking_off', 'deactivated'] as const) {
      clock = ist('2026-10-15 18:05');
      const clinic = await createClinic(app.t.db);
      const sql = how === 'booking_off' ? `UPDATE businesses SET booking_enabled = false WHERE id = $1` : `UPDATE businesses SET deactivated_at = now() WHERE id = $1`;
      const handler = changedBefore('booked', () => app.t.db.query(sql, [clinic.businessId]));
      const call = await phoneCall(clinic, ['1', '1', ''], { handler, from: `+91984508000${how === 'booking_off' ? 1 : 2}` });
      expect(call.events.filter((e) => e.type === 'failed'), how).toEqual([]);
      expect(call.words[2], how).toMatch(/^Your token with Doctor Ramesh Kumar, General physician, is booked\. Token number 18,/);
      expect(call.end, how).toEqual({ type: 'hangup', reason: 'flow_end' });
      expect(await appointments(clinic), how).toEqual([expect.objectContaining({ token: 18, status: 'booked' })]);
    }
  });

  it('reads back a booking whose answer was lost when booking is switched off right after it (F4), and books nothing more', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    // The booking choice saves the booking, its 200 never reaches Exotel, and the clinic switches booking off.
    const lostThenOff: ApiHandler = async (req, meta) => {
      const res = await app.handler(req, meta);
      if (!new URL(req.url).pathname.endsWith('/choice') || res.status !== 200) return res;
      await app.t.db.query(`UPDATE businesses SET booking_enabled = false WHERE id = $1`, [clinic.businessId]);
      return new Response(null, { status: 500 });
    };
    let first = true;
    const handler: ApiHandler = async (req, meta) => {
      if (first && new URL(req.url).pathname.endsWith('/choice')) {
        first = false;
        return lostThenOff(req, meta);
      }
      return app.handler(req, meta);
    };
    const call = await phoneCall(clinic, ['1', '1', '', ''], { handler, from: '+919845080003' });
    // The reception check is turned away (booking off), which sends Exotel back to the offer: it reads the booking
    // back, the choice then answers 200, and the read-back step reads it again.
    expect(branches(call.events)).toEqual(['language 302', 'choice 500', 'reception 404', 'choice 200', 'call-end 200']);
    expect(call.words.slice(2)).toEqual([expect.stringMatching(/^Your token with Doctor Ramesh Kumar/), expect.stringMatching(/^Your token with Doctor Ramesh Kumar/)]);
    expect(call.events.filter((e) => e.type === 'failed')).toEqual([]);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, status: 'booked' })]);
  });

  it('turns every other call away as before once booking is off: no offer, no booking', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const call = { callSid: newCallSid(), from: '+919845080004', to: clinic.exophone };
    expect((await request(app.handler, call, 'menu')).status).toBe(200);
    expect((await request(app.handler, call, 'language', '1')).status).toBe(302);
    expect((await request(app.handler, call, 'offer')).status).toBe(200);
    await app.t.db.query(`UPDATE businesses SET booking_enabled = false WHERE id = $1`, [clinic.businessId]);
    for (const [step, digits] of [['choice', '1'], ['offer', null], ['booked', null]] as const) {
      expect((await request(app.handler, call, step, digits)).status, step).toBe(404);
    }
    expect(await appointments(clinic)).toEqual([]);
  });
});

describe('a reception check that keeps failing (F3)', () => {
  const A_RECEPTION = '+919800000501';
  const B_RECEPTION = '+919800000502';
  const HOLD = 'Please hold while we connect you to the reception.';
  const SORRY = "Sorry, because of a technical problem we can't continue right now.";
  const doctors = [
    { name: 'Dr. Ramesh Kumar', key: 1 },
    { name: 'Dr. Priya Rao', key: 2 },
  ];
  const clinicWith = (receptionPhone: string) => createClinic(app.t.db, { receptionPhone, doctors });
  const callTo = (clinic: TestClinic, from = CALLER) => ({ callSid: newCallSid(), from, to: clinic.exophone });

  /**
   * The API, except that the reception check fails, answering `how` (an error status, or the API with its
   * database out of reach), the first `times` times it is asked (every time by default), for the calls `only`
   * names (every call by default).
   */
  function failingCheck(how: number | 'database_down' = 500, options: { times?: number; only?: string[] } = {}): ApiHandler {
    let left = options.times ?? Infinity;
    const unreachable = () => Promise.reject(new Error('connect ECONNREFUSED (test: the database is down for a moment)'));
    const down = createApp({ ...app.deps, db: { ...app.t.db, query: unreachable, transaction: unreachable } as Database });
    return async (req, meta) => {
      const url = new URL(req.url);
      const chosen = !options.only || options.only.includes(url.searchParams.get('CallSid') ?? '');
      if (!url.pathname.endsWith('/reception') || !chosen || left-- <= 0) return app.handler(req, meta);
      return how === 'database_down' ? down(req, meta) : new Response(null, { status: how });
    };
  }

  /** Each Passthru's answer, in order: "<step> <status>". */
  const branches = (events: CallEvent[]) => events.flatMap((e) => (e.type === 'branch' ? [`${e.step} ${e.status}`] : []));
  /** What the caller heard at each Gather, in order: "<step>: <words>". */
  const heard = (call: { events: CallEvent[]; words: string[] }) =>
    call.events.flatMap((e) => (e.type === 'say' ? [e.step] : [])).map((step, i) => `${step}: ${call.words[i]}`);
  const attemptsOf = async (callSid: string) =>
    (await app.t.db.query<{ n: number }>(`SELECT reception_attempts AS n FROM call_sessions WHERE call_sid = $1`, [callSid])).rows[0].n;
  const doctorOfCall = async (callSid: string) =>
    (await app.t.db.query<{ doctor_id: string | null }>(`SELECT doctor_id FROM call_sessions WHERE call_sid = $1`, [callSid])).rows[0].doctor_id;
  const smsRecorded = async (clinic: TestClinic) =>
    (await app.t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sms_messages WHERE business_id = $1`, [clinic.businessId])).rows[0].n;
  /** The words of a Gather's answer, as the caller hears them. */
  const wordsOf = async (res: Response) => {
    expect(res.status).toBe(200);
    const { gather_prompt: prompt } = (await res.json()) as GatherAnswer;
    return wordsHeard(app, { text: prompt.text, audioUrl: prompt.audio_url });
  };

  /** Runs `fn` with console.warn and console.error silenced: the failures it provokes are logged. */
  async function quietly<T>(fn: () => Promise<T>): Promise<T> {
    const original = { warn: console.warn, error: console.error };
    console.warn = console.error = () => {};
    try {
      return await fn();
    } finally {
      Object.assign(console, original);
    }
  }

  it('allows 2 attempts: the caller’s own and one retry', () => {
    expect(MAX_RECEPTION_ATTEMPTS).toBe(2);
  });

  it('puts a caller who presses 9 through on the first check, from the doctor menu or an offer, counting one attempt', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const atDoctors = await phoneCall(a, ['1', '9']);
    expect(branches(atDoctors.events)).toEqual(['language 200', 'doctor 302', 'reception 200']);
    expect(atDoctors.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await attemptsOf(atDoctors.call.callSid)).toBe(1);
    const atOffer = await phoneCall(a, ['1', '1', '9']);
    expect(branches(atOffer.events)).toEqual(['language 200', 'doctor 200', 'choice 302', 'reception 200']);
    expect(atOffer.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await attemptsOf(atOffer.call.callSid)).toBe(1);
    // A call that moves to the next token and books never asks for the reception: the check sends it back.
    const booking = await phoneCall(a, ['1', '1', '2', '1', ''], { from: '+919845050001' });
    expect(branches(booking.events)).toEqual(['language 200', 'doctor 200', 'choice 302', 'reception 302', 'choice 200', 'call-end 200']);
    expect(await attemptsOf(booking.call.callSid)).toBe(0);
    expect(await appointments(a)).toEqual([expect.objectContaining({ token: 19, status: 'booked' })]);
  });

  it('tries once more after a first check that answers 500 or 404, or fails with the database out of reach, and puts the caller through on the second', async () => {
    for (const how of [500, 404, 'database_down'] as const) {
      const status = how === 'database_down' ? 500 : how;
      clock = ist('2026-10-15 18:05');
      const a = await clinicWith(A_RECEPTION);
      // From the doctor menu: 9, then no key during the hold message.
      const fromDoctors = await quietly(() => phoneCall(a, ['1', '9', ''], { handler: failingCheck(how, { times: 1 }) }));
      expect(branches(fromDoctors.events), `${how} doctors`).toEqual(['language 200', 'doctor 302', `reception ${status}`, 'doctor 302', 'reception 200']);
      expect(heard(fromDoctors).slice(1), `${how} doctors`).toEqual([expect.stringMatching(/^doctors: Please choose your doctor\./), `doctors: ${HOLD}`]);
      expect(fromDoctors.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
      expect(await attemptsOf(fromDoctors.call.callSid)).toBe(2);
      // From an offer: 9, then 1 during the hold message, which books nothing.
      const fromOffer = await quietly(() => phoneCall(a, ['1', '1', '9', '1'], { handler: failingCheck(how, { times: 1 }) }));
      expect(branches(fromOffer.events), `${how} offer`).toEqual(['language 200', 'doctor 200', 'choice 302', `reception ${status}`, 'choice 302', 'reception 200']);
      expect(heard(fromOffer).slice(2), `${how} offer`).toEqual([expect.stringMatching(/^offer: For Doctor .+?, the next available token is number 18,/), `offer: ${HOLD}`]);
      expect(fromOffer.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
      expect(await attemptsOf(fromOffer.call.callSid)).toBe(2);
      expect(await appointments(a)).toEqual([]);
    }
  });

  it("stops after 2 failed checks, whatever keys are pressed: an apology, then the Connect to the clinic's own reception without the check", async () => {
    for (const status of [500, 404]) {
      for (const keys of [['1', '1'], ['9', '9'], ['2', '#'], ['', '']]) {
        clock = ist('2026-10-15 18:05');
        const a = await clinicWith(A_RECEPTION);
        const label = `${status} [${keys.join(',')}]`;
        // From the doctor menu: 9, then `keys` during the hold message and the apology.
        const fromDoctors = await quietly(() => phoneCall(a, ['1', '9', ...keys, '1', '1'], { handler: failingCheck(status) }));
        expect(branches(fromDoctors.events), label).toEqual(['language 200', 'doctor 302', `reception ${status}`, 'doctor 302', `reception ${status}`, 'doctor 200']);
        expect(heard(fromDoctors).slice(2), label).toEqual([`doctors: ${HOLD}`, `doctors: ${SORRY}`]);
        // The doctor choice sent the call on to the tokens flow, whose offer fails on purpose: Exotel's failure branch.
        expect(fromDoctors.events.slice(-2), label).toEqual([
          { type: 'failed', step: 'offer', status: 404 },
          { type: 'connect', to: [A_RECEPTION] },
        ]);
        expect(await attemptsOf(fromDoctors.call.callSid), label).toBe(3);
        expect(await doctorOfCall(fromDoctors.call.callSid), label).toBeNull();
        // From an offer: the same, with the read-back step failing on purpose, as there is no booking to read.
        const fromOffer = await quietly(() => phoneCall(a, ['1', '1', '9', ...keys, '1', '1'], { handler: failingCheck(status) }));
        expect(branches(fromOffer.events), label).toEqual(['language 200', 'doctor 200', 'choice 302', `reception ${status}`, 'choice 302', `reception ${status}`, 'choice 200']);
        expect(heard(fromOffer).slice(3), label).toEqual([`offer: ${HOLD}`, `offer: ${SORRY}`]);
        expect(fromOffer.events.slice(-2), label).toEqual([
          { type: 'failed', step: 'booked', status: 404 },
          { type: 'connect', to: [A_RECEPTION] },
        ]);
        expect(await attemptsOf(fromOffer.call.callSid), label).toBe(3);
        expect(await appointments(a), label).toEqual([]);
        expect(await smsRecorded(a), label).toBe(0);
      }
    }
  });

  it('ends the call after the apology when not even the Connect can reach the reception', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const check = failingCheck(500);
    // The Connect fails too (Exotel's "We didn't dial anyone", then Hangup). Where a Gather's failure branch is
    // still Hangup, as in the live flows, the call ends right after the apology in the same way.
    const handler: ApiHandler = async (req, meta) => (new URL(req.url).pathname.endsWith('/connect') ? new Response(null, { status: 500 }) : check(req, meta));
    const call = await quietly(() => phoneCall(a, ['1', '1', '9', '9', '9', '9'], { handler }));
    expect(heard(call).at(-1)).toBe(`offer: ${SORRY}`);
    expect(call.events.slice(-2)).toEqual([
      { type: 'failed', step: 'booked', status: 404 },
      { type: 'hangup', reason: 'no_reception' },
    ]);
    expect(call.events.filter((e) => e.type === 'connect')).toEqual([]);
    expect(await appointments(a)).toEqual([]);
  });

  it('still ends the loop when the booking choice starts failing too, once the call is on its way to the reception', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    // The reception check fails every time; the booking choice works for the 9, then fails every time after.
    const check = failingCheck(500);
    let choices = 0;
    const handler: ApiHandler = async (req, meta) => (new URL(req.url).pathname.endsWith('/choice') && ++choices > 1 ? new Response(null, { status: 500 }) : check(req, meta));
    const call = await quietly(() => phoneCall(a, ['1', '1', '9', '1', '1', '1', '1'], { handler }));
    expect(branches(call.events)).toEqual(['language 200', 'doctor 200', 'choice 302', 'reception 500', 'choice 500', 'reception 500', 'choice 500', 'reception 500']);
    expect(heard(call).slice(3)).toEqual([`offer: ${HOLD}`, `offer: ${SORRY}`]);
    expect(call.events.slice(-2)).toEqual([
      { type: 'failed', step: 'offer', status: 404 },
      { type: 'connect', to: [A_RECEPTION] },
    ]);
    expect(await attemptsOf(call.call.callSid)).toBe(3);
    expect(await appointments(a)).toEqual([]);
  });

  it('keeps the count across the transfer from the doctors flow to the tokens flow; no key or repeated request lowers it or chooses a doctor', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const call = callTo(a);
    const step = (name: ExotelStep, digits: string | null = null) => request(app.handler, call, name, digits);
    await step('menu');
    expect((await step('language', '1')).status).toBe(200);
    await step('doctors');
    expect((await step('doctor', '9')).status).toBe(302);
    expect((await step('doctor', '9')).status).toBe(302); // the same press, sent twice: counted once
    expect(await attemptsOf(call.callSid)).toBe(1);
    // Exotel asks the reception check, which fails (not asked here), and goes back to the doctor menu.
    expect(await quietly(async () => wordsOf(await step('doctors')))).toBe(HOLD);
    expect(await attemptsOf(call.callSid)).toBe(2);
    for (const key of ['1', '2', '9', '0', '']) {
      expect((await step('doctor', key)).status, key).toBe(302); // to the check again: no doctor is chosen
      expect(await attemptsOf(call.callSid), key).toBe(2);
    }
    // The check fails again: the apology, then the doctor choice sends the call to the tokens flow, away from the check.
    expect(await quietly(async () => wordsOf(await step('doctors')))).toBe(SORRY);
    expect(await attemptsOf(call.callSid)).toBe(3);
    for (const key of ['1', '9']) expect((await step('doctor', key)).status, key).toBe(200);
    // The tokens flow's offer sees the same count: no offer, and its failure branch's Connect reaches A's reception.
    expect((await quietly(() => step('offer'))).status).toBe(404);
    expect((await quietly(() => step('offer'))).status).toBe(404); // asked again: the same
    expect(await attemptsOf(call.callSid)).toBe(3);
    expect(await (await step('connect')).json()).toEqual({ destination: { numbers: [A_RECEPTION] }, max_ringing_duration: 45 });
    expect(await doctorOfCall(call.callSid)).toBeNull();
    expect(await appointments(a)).toEqual([]);
  });

  it('books nothing on the way to the reception, even with a token just offered and 1 pressed at every step', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const call = callTo(a, '+919845050002');
    const step = (name: ExotelStep, digits: string | null = null) => request(app.handler, call, name, digits);
    await step('menu');
    await step('language', '1');
    await step('doctors');
    expect((await step('doctor', '1')).status).toBe(200);
    expect(await wordsOf(await step('offer'))).toMatch(/^For Doctor .+?, the next available token is number 18,/);
    expect((await step('choice', '9')).status).toBe(302);
    // The reception check fails, and Exotel comes back to the offer.
    expect(await quietly(async () => wordsOf(await step('offer')))).toBe(HOLD);
    expect((await step('choice', '1')).status).toBe(302); // to the check again, not a booking
    expect((await step('choice', '1')).status).toBe(302);
    expect(await quietly(async () => wordsOf(await step('offer')))).toBe(SORRY);
    expect((await step('choice', '1')).status).toBe(200); // away from the check
    expect((await quietly(() => step('booked'))).status).toBe(404); // nothing to read back: the failure branch
    expect(await appointments(a)).toEqual([]);
    expect(await smsRecorded(a)).toBe(0);
    // The token it had heard is still free for the next caller.
    const other = await phoneCall(a, ['1', '1', '1', ''], { from: '+919845050003' });
    expect(other.words[2]).toMatch(/^For Doctor .+?, the next available token is number 18,/);
    expect(await appointments(a)).toEqual([expect.objectContaining({ token: 18, phone: '+919845050003' })]);
  });

  it("keeps each call's count to itself, and each clinic's callers to its own reception", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const b = await clinicWith(B_RECEPTION);
    const stuck = callTo(a, '+919845050010');
    // Only the stuck call's reception check fails. While it hears the hold message, another caller to A and
    // one to B press 9.
    const handler = failingCheck(500, { only: [stuck.callSid] });
    let atDoctors = 0;
    const others: Awaited<ReturnType<typeof phoneCall>>[] = [];
    const first = await quietly(() =>
      phoneCall(a, ['1', '9', '', ''], {
        callSid: stuck.callSid,
        from: stuck.from,
        handler,
        beforePress: async (_prompt, step) => {
          if (step === 'doctors' && ++atDoctors === 2) {
            others.push(await phoneCall(a, ['1', '9'], { handler, from: '+919845050011' }), await phoneCall(b, ['1', '9'], { handler, from: '+919845050012' }));
          }
        },
      }),
    );
    expect(heard(first).slice(2)).toEqual([`doctors: ${HOLD}`, `doctors: ${SORRY}`]);
    expect(first.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await attemptsOf(stuck.callSid)).toBe(3);
    // The other calls started from nothing, got through on their first check, each to its own clinic's reception.
    expect(others.map((c) => c.end)).toEqual([
      { type: 'connect', to: [A_RECEPTION] },
      { type: 'connect', to: [B_RECEPTION] },
    ]);
    expect(await Promise.all(others.map((c) => attemptsOf(c.call.callSid)))).toEqual([1, 1]);
    // A request for the stuck call that names B's number is refused, and changes nothing.
    expect((await request(app.handler, { ...stuck, to: b.exophone }, 'doctors')).status).toBe(404);
    expect((await request(app.handler, { ...stuck, to: b.exophone }, 'connect')).status).toBe(404);
    expect(await attemptsOf(stuck.callSid)).toBe(3);
  });

  it('dials nobody when the clinic has no reception number left: only possible once booking is off, when every step refuses', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    // A clinic taking bookings always has a reception number (the database refuses booking without one), so
    // it can go missing only with booking switched off: here, while the caller hears the hold message.
    let offers = 0;
    const call = await quietly(() =>
      phoneCall(a, ['1', '1', '9', '1', '1', '1'], {
        handler: failingCheck(500),
        beforePress: async (_prompt, step) => {
          if (step === 'offer' && ++offers === 2) {
            await app.t.db.query(`UPDATE businesses SET booking_enabled = false, reception_phone = NULL WHERE id = $1`, [a.businessId]);
          }
        },
      }),
    );
    expect(heard(call).at(-1)).toBe(`offer: ${HOLD}`);
    // The choice refuses (booking off), the failing check sends the caller back, the offer refuses too, and its
    // failure branch's Connect has no number to give: Exotel's "We didn't dial anyone". No number is guessed.
    expect(call.events.slice(-3)).toEqual([
      { type: 'branch', step: 'reception', status: 500 },
      { type: 'failed', step: 'offer', status: 404 },
      { type: 'hangup', reason: 'no_reception' },
    ]);
    expect(call.events.filter((e) => e.type === 'connect')).toEqual([]);
    expect(await appointments(a)).toEqual([]);
  });

  it('says the hold message and the apology in the caller’s Kannada or Hindi, with sentences the voice apology already uses', async () => {
    for (const [key, language] of [
      ['2', 'kn'],
      ['3', 'hi'],
    ] as const) {
      clock = ist('2026-10-15 18:05');
      const a = await clinicWith(A_RECEPTION);
      const call = await quietly(() => phoneCall(a, [key, '1', '9', '', ''], { handler: failingCheck(500) }));
      const atOffer = call.events.filter((e): e is Extract<CallEvent, { type: 'say' }> => e.type === 'say' && e.step === 'offer');
      expect(atOffer, language).toHaveLength(3);
      expect(await listen(atOffer[1].audioUrl!), language).toEqual(receptionHoldPrompt(language).parts.map((part) => `${language}: ${part}`));
      expect(await listen(atOffer[2].audioUrl!), language).toEqual(receptionUnreachablePrompt(language).parts.map((part) => `${language}: ${part}`));
      expect(call.end, language).toEqual({ type: 'connect', to: [A_RECEPTION] });
      // No new Kannada or Hindi wording: both are the voice apology's sentences ("Sorry, because of a technical
      // problem…" and "Please hold while we connect you to the reception.").
      expect([...receptionUnreachablePrompt(language).parts, ...receptionHoldPrompt(language).parts]).toEqual(speechFailedPrompt(language).parts);
    }
  });

  it('leaves a booking whose answer was lost as F4 does, even when the reception check fails too: read back, never sent to the reception', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const from = '+919845050020';
    // 1 books token 18, but its 200 is lost (a 500 in its place), and the reception check Exotel asks next fails too.
    let lost = 1;
    const check = failingCheck(500, { times: 1 });
    const handler: ApiHandler = async (req, meta) => {
      const res = await check(req, meta);
      return new URL(req.url).pathname.endsWith('/choice') && lost-- > 0 ? new Response(null, { status: 500 }) : res;
    };
    const call = await phoneCall(a, ['1', '1', '1', '', ''], { handler, from });
    expect(branches(call.events)).toEqual(['language 200', 'doctor 200', 'choice 500', 'reception 500', 'choice 200', 'call-end 200']);
    expect(call.words[3]).toMatch(/^Your token with Doctor .+? is booked\. Token number 18,/); // at the offer: the booking read back
    expect(call.words[4]).toBe(call.words[3]); // and at the read-back step
    expect(await attemptsOf(call.call.callSid)).toBe(0);
    await app.settle();
    expect(await appointments(a)).toEqual([expect.objectContaining({ token: 18, phone: from, status: 'booked' })]);
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('still takes calls on a database without migration 0011, as before F3: books, and 9 reaches the clinic’s own reception, counting nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0010-calls-'));
    const migrations = ['0001_initial', '0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard', '0005_voice_audio'];
    migrations.push('0006_sms_messages', '0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic');
    for (const name of migrations) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    const logged: string[] = [];
    // A database at 0010 lacks 0012 as well: each doctor menu and token offer logs that F5 counts nothing there.
    const about = (migration: string) => logged.filter((line) => line.includes(`(migration ${migration})`));
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(' '));
    try {
      const column = await old.db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'call_sessions' AND column_name = 'reception_attempts'`);
      expect(column.rows).toEqual([]);
      clock = ist('2026-10-15 18:05');
      const handler = createApp({ ...app.deps, db: old.db });
      const a = await createClinic(old.db, { receptionPhone: A_RECEPTION, doctors });
      const booking = await phoneCall(a, ['1', '1', '1', ''], { handler, from: '+919845050030' });
      expect(branches(booking.events)).toEqual(['language 200', 'doctor 200', 'choice 200', 'call-end 200']);
      expect(booking.words.at(-1)).toMatch(/^Your token with Doctor .+? is booked\. Token number 18,/);
      expect(about('0011')).toEqual([]);
      expect(about('0012')).toHaveLength(2); // the doctor menu and the offer
      // Nor has it 0013: the offer can't let the caller change their doctor, and says so (once per offer).
      expect(about('0013')).toEqual([expect.stringMatching(/call_sessions\.choosing_doctor is missing \(migration 0013\)/)]);
      expect(logged).toHaveLength(3);
      // 9 from the doctor menu and from an offer: the count can't be saved, so the call goes on as before F3.
      const fromDoctors = await phoneCall(a, ['1', '9'], { handler, from: '+919845050031' });
      expect(branches(fromDoctors.events)).toEqual(['language 200', 'doctor 302', 'reception 200']);
      expect(fromDoctors.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
      const fromOffer = await phoneCall(a, ['1', '1', '9'], { handler, from: '+919845050032' });
      expect(branches(fromOffer.events)).toEqual(['language 200', 'doctor 200', 'choice 302', 'reception 200']);
      expect(fromOffer.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
      expect(about('0011')).toHaveLength(2);
      for (const line of about('0011')) expect(line).toMatch(/call_sessions\.reception_attempts is missing \(migration 0011\)/);
      expect(about('0012')).toHaveLength(5); // 2 + the doctor menu + the doctor menu and the offer
      expect(about('0013')).toHaveLength(2); // the two offers
      expect(logged).toHaveLength(9);
      const booked = await old.db.query(`SELECT token, status FROM appointments WHERE business_id = $1`, [a.businessId]);
      expect(booked.rows).toEqual([{ token: 18, status: 'booked' }]);
    } finally {
      console.error = original;
      await app.settle();
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a doctor or booking choice that keeps failing (F5)', () => {
  const A_RECEPTION = '+919800000601';
  const B_RECEPTION = '+919800000602';
  const HOLD = 'Please hold while we connect you to the reception.';
  const SORRY = "Sorry, because of a technical problem we can't continue right now.";
  const DOCTOR_MENU = /^Please choose your doctor\./;
  const OFFER_18 = /^For Doctor .+?, the next available token is number 18,/;
  const doctors = [
    { name: 'Dr. Ramesh Kumar', key: 1 },
    { name: 'Dr. Priya Rao', key: 2 },
  ];
  const clinicWith = (receptionPhone: string, list = doctors) => createClinic(app.t.db, { receptionPhone, doctors: list });
  const stepOf = (req: Request) => new URL(req.url).pathname.split('/').pop() ?? '';
  const sidOf = (req: Request) => new URL(req.url).searchParams.get('CallSid') ?? '';
  /** `n` copies of `key`: a caller who keeps pressing it (with '', who presses nothing however often a menu repeats). */
  const times = (n: number, key: string) => Array<string>(n).fill(key);
  /** `n` rounds of the given Passthru answers, flattened. */
  const rounds = (n: number, ...answers: string[]) => Array.from({ length: n }, () => answers).flat();

  /** The API, except that `steps` answer `status` (every time, or the first `count` times), for the calls `only` names (every call by default). */
  function failing(steps: ExotelStep[], status = 500, options: { count?: number; only?: string[]; handler?: ApiHandler } = {}): ApiHandler {
    let left = options.count ?? Infinity;
    const next = options.handler ?? app.handler;
    return async (req, meta) => {
      const chosen = steps.includes(stepOf(req) as ExotelStep) && (!options.only || options.only.includes(sidOf(req)));
      return chosen && left-- > 0 ? new Response(null, { status }) : next(req, meta);
    };
  }

  /** The API as Exotel reaches it when a flow's `step` Passthru has a wrong secret in its URL: the API's own 404. */
  const wrongSecretFor =
    (step: ExotelStep): ApiHandler =>
    (req, meta) =>
      app.handler(stepOf(req) === step ? new Request(req.url.replace(`/${EXOTEL_SECRET}/`, '/not-the-exotel-secret/')) : req, meta);

  /** The API, except that database statements containing `marker` fail (every time, or the first `times`): a write that can't be saved. */
  function failingStatement(marker: string, times = Infinity): ApiHandler {
    const db = app.t.db;
    let left = times;
    const query = ((sql: string, params?: unknown[]) =>
      sql.includes(marker) && left-- > 0 ? Promise.reject(new Error('test: this statement fails')) : db.query(sql, params)) as Database['query'];
    return createApp({ ...app.deps, db: { ...db, query } as Database });
  }
  /** The menu's count (countMenu), the reception check's (unansweredMenusAtCheck), and the booking choice recording a booking on the call. */
  const MENU_COUNT = 'SET unanswered_menus = $3, menu_steps = $4';
  const CHECK_COUNT = 'menu_steps = steps + $4';
  const BOOKING_STATE = 'retry = $4, wrong_keys = $5, appointment_id = $6';

  /** The API, except that the first `times` bookings fail inside their transaction: nothing is saved. */
  function failingBooking(times: number): ApiHandler {
    const db = app.t.db;
    let left = times;
    const transaction = ((fn: Parameters<Database['transaction']>[0]) =>
      left-- > 0 ? Promise.reject(new Error('test: the booking fails')) : db.transaction(fn)) as Database['transaction'];
    return createApp({ ...app.deps, db: { ...db, transaction } as Database });
  }

  /**
   * The API, except that the first statement containing `marker` waits until `release()`: a request that has loaded
   * the call and is held before its write (as a slow database could hold it), while other requests go on. The other
   * requests run meanwhile, one after another: PGlite, through one connection, never runs two statements at once.
   */
  function heldAt(marker: string) {
    const db = app.t.db;
    let release!: () => void;
    let arrive!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    let held = false;
    const query = ((sql: string, params?: unknown[]) => {
      if (held || !sql.includes(marker)) return db.query(sql, params);
      held = true;
      arrive();
      return gate.then(() => db.query(sql, params));
    }) as Database['query'];
    return { handler: createApp({ ...app.deps, db: { ...db, query } as Database }), reached, release };
  }

  /**
   * `handler`, except that each request for `steps` is made twice, as when Exotel asks a Gather's Fallback URL (the
   * same URL) after the first request answered too late: the first does its work, and Exotel uses the second's answer.
   */
  function askedTwice(handler: ApiHandler, steps: ExotelStep[]): ApiHandler {
    return async (req, meta) => {
      if (!steps.includes(stepOf(req) as ExotelStep)) return handler(req, meta);
      await handler(new Request(req.url), meta);
      return handler(new Request(req.url), meta);
    };
  }

  /** `handler`, noting the call's unanswered menus right after each reception check. */
  function noting(handler: ApiHandler, seen: number[]): ApiHandler {
    return async (req, meta) => {
      const res = await handler(req, meta);
      if (stepOf(req) === 'reception') seen.push((await stateOf(sidOf(req))).unanswered_menus);
      return res;
    };
  }

  /** Each Passthru's answer, in order: "<step> <status>". */
  const branches = (events: CallEvent[]) => events.flatMap((e) => (e.type === 'branch' ? [`${e.step} ${e.status}`] : []));
  /** What each Gather's answer said, once per visit (a menu's own repeats left out): "<step>: <words>". */
  function visits(call: { events: CallEvent[]; words: string[] }): string[] {
    const out: string[] = [];
    let said = 0;
    call.events.forEach((e, i) => {
      if (e.type !== 'say') return;
      if (call.events[i - 1]?.type !== 'say') out.push(`${e.step}: ${call.words[said]}`);
      said++;
    });
    return out;
  }
  type State = { steps: number; menu_steps: number | null; unanswered_menus: number; reception_attempts: number; doctor: boolean; wants_reception: boolean };
  const stateOf = async (callSid: string) =>
    (
      await app.t.db.query<State>(
        `SELECT steps, menu_steps, unanswered_menus, reception_attempts, doctor_id IS NOT NULL AS doctor, wants_reception FROM call_sessions WHERE call_sid = $1`,
        [callSid],
      )
    ).rows[0];
  const smsRecorded = async (clinic: TestClinic) =>
    (await app.t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sms_messages WHERE business_id = $1`, [clinic.businessId])).rows[0].n;
  /** The words of a Gather's answer, as the caller hears them. */
  async function wordsOfMenu(res: Response) {
    expect(res.status).toBe(200);
    const { gather_prompt: prompt } = (await res.json()) as GatherAnswer;
    return wordsHeard(app, { text: prompt.text, audioUrl: prompt.audio_url });
  }

  /** Runs `fn`, keeping what it logged with console.warn and console.error instead of printing it. */
  async function logged<T>(fn: () => Promise<T>): Promise<[T, string[]]> {
    const lines: string[] = [];
    const original = { warn: console.warn, error: console.error };
    console.warn = console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    try {
      return [await fn(), lines];
    } finally {
      Object.assign(console, original);
    }
  }
  const quietly = async <T,>(fn: () => Promise<T>) => (await logged(fn))[0];

  it('counts a menu the reception check found unanswered as 2 halves, one asked for again as 1, and acts at 4 (two menus)', () => {
    expect(UNANSWERED_MENUS).toEqual({ checked: 2, requestedAgain: 1, limit: 4 });
  });

  it("puts a caller whose doctor choice answers 500 every time through to their own clinic's reception after the second failure, whatever they press", async () => {
    for (const [label, keys] of [
      ['9', times(5, '9')],
      ['1', times(5, '1')],
      ['no key', times(12, '')],
    ] as const) {
      clock = ist('2026-10-15 18:05');
      const a = await clinicWith(A_RECEPTION);
      const [call, lines] = await logged(() => phoneCall(a, ['1', ...keys], { handler: failing(['doctor'], 500) }));
      expect(branches(call.events), label).toEqual(['language 200', 'doctor 500', 'reception 302', 'doctor 500', 'reception 200']);
      // The first failure is retried: the doctor menu again, as it was. The second puts the caller through.
      const menus = visits(call).slice(1);
      expect(menus, label).toEqual([expect.stringMatching(/^doctors: Please choose your doctor\./), menus[0]]);
      expect(call.end, label).toEqual({ type: 'connect', to: [A_RECEPTION] });
      expect(await stateOf(call.call.callSid), label).toEqual({ steps: 0, menu_steps: MENU_COUNTED, unanswered_menus: 4, reception_attempts: 0, doctor: false, wants_reception: false });
      expect(await appointments(a), label).toEqual([]);
      expect(lines.filter((line) => line.includes("didn't answer a menu")), label).toHaveLength(2);
      expect(lines.join('\n'), label).not.toContain(CALLER.slice(3));
    }
  });

  it('does the same when the doctor choice answers 404: a failing step, and the API refusing a wrong secret in the flow', async () => {
    for (const [label, handler] of [
      ['404', failing(['doctor'], 404)],
      ['wrong secret', wrongSecretFor('doctor')],
    ] as const) {
      clock = ist('2026-10-15 18:05');
      const a = await clinicWith(A_RECEPTION);
      const call = await quietly(() => phoneCall(a, ['1', '1', '1', '1'], { handler }));
      expect(branches(call.events), label).toEqual(['language 200', 'doctor 404', 'reception 302', 'doctor 404', 'reception 200']);
      expect(call.end, label).toEqual({ type: 'connect', to: [A_RECEPTION] });
      expect(await stateOf(call.call.callSid), label).toMatchObject({ unanswered_menus: 4, doctor: false });
    }
  });

  it('puts a caller whose booking choice answers 500 or 404 every time through after the second failure, with nothing booked, whatever they press', async () => {
    for (const status of [500, 404]) {
      for (const [label, keys] of [
        ['1', times(4, '1')],
        ['2', times(4, '2')],
        ['9', times(4, '9')],
        ['no key', times(10, '')],
      ] as const) {
        clock = ist('2026-10-15 18:05');
        const a = await clinicWith(A_RECEPTION);
        const what = `${status} ${label}`;
        const call = await quietly(() => phoneCall(a, ['1', '1', ...keys], { handler: failing(['choice'], status) }));
        expect(branches(call.events), what).toEqual(['language 200', 'doctor 200', `choice ${status}`, 'reception 302', `choice ${status}`, 'reception 200']);
        // The same token offered again after the first failure: nothing was saved.
        const offers = visits(call).filter((line) => line.startsWith('offer: '));
        expect(offers, what).toEqual([expect.stringMatching(/^offer: For Doctor .+?, the next available token is number 18,/), offers[0]]);
        expect(call.end, what).toEqual({ type: 'connect', to: [A_RECEPTION] });
        expect(await appointments(a), what).toEqual([]);
        expect(await smsRecorded(a), what).toBe(0);
        // Token 18 is still free for the next caller.
        const next = await phoneCall(a, ['1', '1', '1', ''], { from: '+919845060001' });
        expect(next.words[2], what).toMatch(OFFER_18);
        expect(await appointments(a), what).toEqual([expect.objectContaining({ token: 18, phone: '+919845060001', status: 'booked' })]);
      }
    }
  });

  it('retries a single failure as before: the menu again, then the call goes on and the count starts again', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    // The doctor choice fails once; 2 then chooses Dr. Priya Rao, whose first token is booked.
    const seen: number[] = [];
    const doctorOnce = await quietly(() => phoneCall(a, ['1', '1', '2', '1', ''], { handler: noting(failing(['doctor'], 500, { count: 1 }), seen), from: '+919845060020' }));
    expect(branches(doctorOnce.events)).toEqual(['language 200', 'doctor 500', 'reception 302', 'doctor 200', 'choice 200', 'call-end 200']);
    expect(seen).toEqual([2]);
    expect((await stateOf(doctorOnce.call.callSid)).unanswered_menus).toBe(0); // from the offer on, after the doctor was chosen
    // The booking choice fails once; 1 then books the token offered again, once.
    const choiceOnce = await quietly(() => phoneCall(a, ['1', '1', '1', '1', ''], { handler: failing(['choice'], 404, { count: 1 }), from: '+919845060021' }));
    expect(branches(choiceOnce.events)).toEqual(['language 200', 'doctor 200', 'choice 404', 'reception 302', 'choice 200', 'call-end 200']);
    const booked = (await appointments(a)).map((b) => `${b.doctor} ${b.token} ${b.phone}`).sort();
    expect(booked).toEqual(['Dr. Priya Rao 18 +919845060020', 'Dr. Ramesh Kumar 18 +919845060021']);
  });

  it('counts only failures in a row: a recorded answer (a wrong key here) between two failures starts the count again', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    // The doctor choice fails on its 1st, 3rd and 5th requests, and works on the others.
    let doctorRequests = 0;
    const alternate: ApiHandler = (req, meta) => (stepOf(req) === 'doctor' && ++doctorRequests % 2 === 1 ? Promise.resolve(new Response(null, { status: 500 })) : app.handler(req, meta));
    const seen: number[] = [];
    const call = await quietly(() => phoneCall(a, ['1', '1', '7', '1', '8', '1', '2', '1', ''], { handler: noting(alternate, seen) }));
    expect(branches(call.events)).toEqual([
      'language 200',
      ...rounds(2, 'doctor 500', 'reception 302', 'doctor 302', 'reception 302'),
      ...['doctor 500', 'reception 302', 'doctor 200'],
      ...['choice 200', 'call-end 200'],
    ]);
    // 2 after each failure; a check after a recorded answer counts nothing, and the menu after it starts again from 0.
    expect(seen).toEqual([2, 2, 2, 2, 2]);
    expect(call.end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(await appointments(a)).toEqual([expect.objectContaining({ doctor: 'Dr. Priya Rao', status: 'booked' })]);
  });

  it('never counts a recorded answer as a failure: Next, wrong keys and no key, the 20-step limit included', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const seen: number[] = [];
    // Two wrong keys at the doctor menu, then Dr. Ramesh Kumar; Next six times, two wrong keys, then 1.
    const keys = ['1', '7', '0', '1', ...times(6, '2'), '5', '7', '1', ''];
    const call = await phoneCall(a, keys, { handler: noting(app.handler, seen) });
    expect(seen).toEqual(times(10, '').map(() => 0));
    expect(branches(call.events).filter((b) => b.startsWith('reception'))).toEqual(times(10, 'reception 302'));
    expect(call.end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(await appointments(a)).toEqual([expect.objectContaining({ token: 24, doctor: 'Dr. Ramesh Kumar', status: 'booked' })]);
    // No key for a whole menu is a recorded answer too, never counted as unanswered: the menu after it puts the caller
    // through (WRONG_KEYS_LIMIT's no-key rule), without the reception check counting anything.
    const silentSeen: number[] = [];
    const silent = await phoneCall(a, ['1', '', '', '', ''], { handler: noting(app.handler, silentSeen), from: '+919845060029' });
    expect(branches(silent.events)).toEqual(['language 200', 'doctor 302', 'reception 302', 'doctor 302', 'reception 200']);
    expect(silentSeen).toEqual([0, 0]);
    expect(silent.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect((await stateOf(silent.call.callSid)).unanswered_menus).toBe(0);
    // Next every time: the 20-step limit still puts the caller through, with nothing counted as unanswered.
    const going = await phoneCall(a, ['1', '1', ...times(25, '2')], { from: '+919845060003' });
    expect(going.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(branches(going.events).filter((b) => b === 'choice 302')).toHaveLength(MAX_STEPS - 1);
    expect((await stateOf(going.call.callSid)).unanswered_menus).toBe(0);
  });

  it('puts a caller who presses 9 through on the first check, and after a failure too', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const atOnce = await phoneCall(a, ['1', '9']);
    expect(branches(atOnce.events)).toEqual(['language 200', 'doctor 302', 'reception 200']);
    expect(atOnce.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await stateOf(atOnce.call.callSid)).toMatchObject({ unanswered_menus: 0, wants_reception: true });
    // The doctor choice fails once, then 9 is recorded, and the check puts the caller through.
    const afterDoctor = await quietly(() => phoneCall(a, ['1', '1', '9'], { handler: failing(['doctor'], 500, { count: 1 }), from: '+919845060004' }));
    expect(branches(afterDoctor.events)).toEqual(['language 200', 'doctor 500', 'reception 302', 'doctor 302', 'reception 200']);
    expect(afterDoctor.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await stateOf(afterDoctor.call.callSid)).toMatchObject({ unanswered_menus: 2, wants_reception: true, reception_attempts: 1 });
    // The same at an offer.
    const afterChoice = await quietly(() => phoneCall(a, ['1', '1', '1', '9'], { handler: failing(['choice'], 500, { count: 1 }), from: '+919845060005' }));
    expect(branches(afterChoice.events)).toEqual(['language 200', 'doctor 200', 'choice 500', 'reception 302', 'choice 302', 'reception 200']);
    expect(afterChoice.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await appointments(a)).toEqual([]);
  });

  it("fails the menu, logging why, when its count can't be saved, so that Exotel's failure branch takes the call", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const [call, lines] = await logged(() => phoneCall(a, ['1', '1'], { handler: failingStatement(MENU_COUNT) }));
    expect(branches(call.events)).toEqual(['language 200']);
    // The doctor menu answers 500 and nothing is played: Exotel takes the URL-failure branch (modelled here as the Connect).
    expect(call.events.slice(-2)).toEqual([
      { type: 'failed', step: 'doctors', status: 500 },
      { type: 'connect', to: [A_RECEPTION] },
    ]);
    expect(lines.some((line) => /a menu for a call to clinic \S+ could not be counted \(Error: test: this statement fails\); the menu fails/.test(line))).toBe(true);
    expect(await stateOf(call.call.callSid)).toMatchObject({ menu_steps: null, unanswered_menus: 0 });
  });

  it("still ends the loop when the reception check can't save its count: the next menus count it, then F3's retry puts the caller through", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const handler = failing(['doctor'], 500, { handler: failingStatement(CHECK_COUNT) });
    const [call, lines] = await logged(() => phoneCall(a, ['1', ...times(8, '1')], { handler }));
    expect(branches(call.events)).toEqual(['language 200', ...rounds(4, 'doctor 500', 'reception 500'), 'doctor 500', 'reception 200']);
    // Each menu after a failed check is one asked for again: 1 half each, so the fifth is F3's hold message.
    expect(visits(call).slice(1).map((line) => (DOCTOR_MENU.test(line.slice('doctors: '.length)) ? 'doctors: menu' : line))).toEqual([
      ...times(4, 'doctors: menu'),
      `doctors: ${HOLD}`,
    ]);
    expect(call.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await stateOf(call.call.callSid)).toMatchObject({ unanswered_menus: 4, reception_attempts: 2, doctor: false });
    expect(lines.filter((line) => line.includes('the reception check fails, and the next menu counts it'))).toHaveLength(4);
  });

  it('goes on as usual when Exotel asks for every menu twice, and counts a reception check asked for twice once', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    // Every doctor menu and offer asked for twice: the same words, and Next and a booking as usual.
    const reference = await phoneCall(a, ['1', '1', '2', '1', ''], { from: '+919845060006' });
    const call = await quietly(() => phoneCall(a, ['1', '1', '2', '1', ''], { handler: askedTwice(app.handler, ['doctors', 'offer']), from: '+919845060007' }));
    expect(branches(call.events)).toEqual(['language 200', 'doctor 200', 'choice 302', 'reception 302', 'choice 200', 'call-end 200']);
    expect(call.words.slice(1, 3)).toEqual(reference.words.slice(1, 3)); // the doctor menu, and token 18 offered
    expect(call.words[3]).toMatch(/^For Doctor .+?, the next available token is number 20,/); // 19 went to the reference call
    expect((await appointments(a)).map((b) => `${b.token} ${b.phone}`)).toEqual(['19 +919845060006', '20 +919845060007']);
    // A reception check asked for twice after each failure answers the same both times and counts the menu once.
    const twiceChecked = await quietly(() => phoneCall(a, ['1', ...times(4, '1')], { handler: askedTwice(failing(['doctor'], 500), ['reception']), from: '+919845060008' }));
    expect(branches(twiceChecked.events)).toEqual(['language 200', 'doctor 500', 'reception 302', 'doctor 500', 'reception 200']);
    expect(await stateOf(twiceChecked.call.callSid)).toMatchObject({ unanswered_menus: 4, menu_steps: MENU_COUNTED });
  });

  it('still retries one failure when each menu is asked for twice, and puts the caller through after the second, with the hold message', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const call = await quietly(() => phoneCall(a, ['1', ...times(4, '1')], { handler: askedTwice(failing(['doctor'], 500), ['doctors']) }));
    // 1 half for the first menu's second request and 2 for its failure make 3: retried. The second menu's second
    // request makes 4: it plays F3's hold message, and the reception check then puts the caller through.
    expect(branches(call.events)).toEqual(['language 200', 'doctor 500', 'reception 302', 'doctor 500', 'reception 200']);
    expect(visits(call).slice(1)).toEqual([expect.stringMatching(/^doctors: Please choose your doctor\./), `doctors: ${HOLD}`]);
    expect(call.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await stateOf(call.call.callSid)).toMatchObject({ unanswered_menus: 4, reception_attempts: 2, doctor: false });
  });

  it('counts two copies of a menu, or of a reception check, that loaded the call before either wrote, once (simulated: PGlite takes their statements in turn)', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const call = { callSid: newCallSid(), from: '+919845060009', to: a.exophone };
    expect((await request(app.handler, call, 'menu')).status).toBe(200);
    expect((await request(app.handler, call, 'language', '1')).status).toBe(200);
    // Both load the call before either writes (one connection: load, load, write, write). The second finds the call
    // changed and counts nothing; both play the menu.
    const [[first, second], menuLines] = await logged(() => Promise.all([request(app.handler, call, 'doctors'), request(app.handler, call, 'doctors')]));
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await first.json()).toEqual(await second.json());
    expect(await stateOf(call.callSid)).toMatchObject({ menu_steps: 0, unanswered_menus: 0 });
    expect(menuLines.filter((line) => line.includes('changed after this menu was asked for'))).toHaveLength(1);
    // The doctor choice failed (no request reached the API); two copies of the check then count the menu once, and
    // the second answers as the first did, without logging the count again.
    const [checks, checkLines] = await logged(() => Promise.all([request(app.handler, call, 'reception'), request(app.handler, call, 'reception')]));
    expect(checks.map((res) => res.status)).toEqual([302, 302]);
    expect(await stateOf(call.callSid)).toMatchObject({ menu_steps: MENU_COUNTED, unanswered_menus: 2 });
    expect(checkLines.filter((line) => line.includes("didn't answer a menu"))).toHaveLength(1);
  });

  it("ends the call with F3's hold message, apology and failing menu when the reception check fails too, in both flows", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    // The doctors flow: the doctor choice and the check fail every time.
    const doctorsFlow = await quietly(() => phoneCall(a, ['1', ...times(8, '1')], { handler: failing(['doctor', 'reception'], 500) }));
    expect(branches(doctorsFlow.events)).toEqual(['language 200', ...rounds(6, 'doctor 500', 'reception 500')]);
    expect(visits(doctorsFlow).slice(5)).toEqual([`doctors: ${HOLD}`, `doctors: ${SORRY}`]);
    expect(doctorsFlow.events.slice(-2)).toEqual([
      { type: 'failed', step: 'doctors', status: 404 },
      { type: 'connect', to: [A_RECEPTION] },
    ]);
    expect(await stateOf(doctorsFlow.call.callSid)).toMatchObject({ reception_attempts: 3, doctor: false });
    // The tokens flow: the booking choice and the check fail every time, with 1 pressed at every offer.
    const tokensFlow = await quietly(() => phoneCall(a, ['1', '1', ...times(8, '1')], { handler: failing(['choice', 'reception'], 500), from: '+919845060010' }));
    expect(branches(tokensFlow.events)).toEqual(['language 200', 'doctor 200', ...rounds(6, 'choice 500', 'reception 500')]);
    expect(visits(tokensFlow).slice(-2)).toEqual([`offer: ${HOLD}`, `offer: ${SORRY}`]);
    expect(tokensFlow.events.at(-2)).toEqual({ type: 'failed', step: 'offer', status: 404 });
    expect(await appointments(a)).toEqual([]);
  });

  it("leaves F2's recovery as it was: several doctors go to the reception on the first check, a clinic's only doctor gets the retry", async () => {
    clock = ist('2026-10-15 18:05');
    // Several doctors, the language step fails, and the booking choice fails every time: F2 has already sent the caller to the reception.
    const a = await clinicWith(A_RECEPTION);
    const several = await quietly(() => phoneCall(a, ['1', '1', '1'], { handler: failing(['language', 'choice'], 500) }));
    expect(branches(several.events)).toEqual(['language 500', 'choice 500', 'reception 200']);
    expect(several.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    // One doctor: F2 chooses them and offers token 18; the booking choice then fails twice in a row.
    const b = await clinicWith(B_RECEPTION, [{ name: 'Dr. Only', key: 1 }]);
    const one = await quietly(() => phoneCall(b, ['1', '1', '1', '1'], { handler: failing(['language', 'choice'], 500), from: '+919845060011' }));
    expect(branches(one.events)).toEqual(['language 500', 'choice 500', 'reception 302', 'choice 500', 'reception 200']);
    expect(one.words[1]).toMatch(OFFER_18);
    expect(one.end).toEqual({ type: 'connect', to: [B_RECEPTION] });
    expect(await appointments(b)).toEqual([]);
  });

  it("leaves F4's read-back as it was: a booking whose answer is lost is read back, never counted, and booked once", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const from = '+919845060012';
    // The booking choice books token 18, but its 200 is replaced by a 500, three times over.
    let lost = 3;
    const losing: ApiHandler = async (req, meta) => {
      const res = await app.handler(req, meta);
      return stepOf(req) === 'choice' && lost-- > 0 ? new Response(null, { status: 500 }) : res;
    };
    const seen: number[] = [];
    const call = await phoneCall(a, ['1', '1', '1', '', '', '', ''], { handler: noting(losing, seen), from });
    expect(branches(call.events)).toEqual(['language 200', 'doctor 200', ...rounds(3, 'choice 500', 'reception 302'), 'choice 200', 'call-end 200']);
    expect(seen).toEqual([0, 0, 0]);
    for (const words of call.words.slice(3)) expect(words).toMatch(/^Your token with Doctor .+? is booked\. Token number 18,/);
    await app.settle();
    expect(await appointments(a)).toEqual([expect.objectContaining({ token: 18, phone: from, status: 'booked' })]);
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it("keeps each call's count to itself and each clinic's callers to its own reception; a new call starts with nothing counted", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const b = await clinicWith(B_RECEPTION);
    // One call to each clinic whose doctor choice fails every time, and a working call to each meanwhile.
    const stuckA = newCallSid();
    const stuckB = newCallSid();
    const handler = failing(['doctor'], 500, { only: [stuckA, stuckB] });
    const toA = await quietly(() => phoneCall(a, ['1', ...times(4, '1')], { handler, callSid: stuckA, from: '+919845060013' }));
    const okA = await phoneCall(a, ['1', '9'], { handler, from: '+919845060014' });
    const toB = await quietly(() => phoneCall(b, ['1', ...times(4, '2')], { handler, callSid: stuckB, from: '+919845060015' }));
    const okB = await phoneCall(b, ['1', '1', '1', ''], { handler, from: '+919845060016' });
    expect(toA.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(toB.end).toEqual({ type: 'connect', to: [B_RECEPTION] });
    expect(okA.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(okB.end).toEqual({ type: 'hangup', reason: 'flow_end' });
    for (const sid of [okA.call.callSid, okB.call.callSid]) expect((await stateOf(sid)).unanswered_menus, sid).toBe(0);
    // Requests for A's stuck call that name B's number are refused, and change nothing.
    const before = await stateOf(stuckA);
    const asB = { callSid: stuckA, from: '+919845060013', to: b.exophone };
    for (const step of ['doctors', 'offer', 'reception', 'connect'] as const) expect((await quietly(() => request(app.handler, asB, step))).status, step).toBe(404);
    expect(await stateOf(stuckA)).toEqual(before);
    // A new call to A starts with nothing counted, and its first doctor menu is the menu.
    const fresh = { callSid: newCallSid(), from: '+919845060017', to: a.exophone };
    await request(app.handler, fresh, 'menu');
    expect(await stateOf(fresh.callSid)).toMatchObject({ menu_steps: null, unanswered_menus: 0, reception_attempts: 0 });
    await request(app.handler, fresh, 'language', '1');
    expect(await wordsOfMenu(await request(app.handler, fresh, 'doctors'))).toMatch(DOCTOR_MENU);
    expect(await stateOf(fresh.callSid)).toMatchObject({ menu_steps: 0, unanswered_menus: 0 });
  });

  it('still takes calls on a database without migration 0012, as before F5: bookings, 9, and a failing doctor choice going round, each menu logged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kartha-0011-calls-'));
    const migrations = ['0001_initial', '0002_account_recovery', '0003_token_booking', '0004_clinic_dashboard', '0005_voice_audio', '0006_sms_messages'];
    migrations.push('0007_sms_after_call', '0008_sms_send_by', '0009_sms_unconfirmed', '0010_booking_sms_per_clinic', '0011_call_reception_attempts');
    for (const name of migrations) await copyFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), join(dir, `${name}.sql`));
    const old = await startTestDatabase({ migrations: dir });
    try {
      const columns = await old.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'call_sessions' AND column_name IN ('menu_steps', 'unanswered_menus')`);
      expect(columns.rows).toEqual([]);
      clock = ist('2026-10-15 18:05');
      const handler = createApp({ ...app.deps, db: old.db });
      const clinic = await createClinic(old.db, { receptionPhone: A_RECEPTION, doctors });
      const [booking, bookingLog] = await logged(() => phoneCall(clinic, ['1', '1', '1', ''], { handler, from: '+919845060018' }));
      expect(branches(booking.events)).toEqual(['language 200', 'doctor 200', 'choice 200', 'call-end 200']);
      // The doctor menu and the offer each log the missing 0012; the offer also logs the missing 0013 (no key 3).
      expect(bookingLog.filter((line) => /call_sessions\.unanswered_menus is missing \(migration 0012\)/.test(line))).toHaveLength(2);
      expect(bookingLog.filter((line) => /call_sessions\.choosing_doctor is missing \(migration 0013\)/.test(line))).toHaveLength(1);
      expect(bookingLog).toHaveLength(3);
      const nine = await quietly(() => phoneCall(clinic, ['1', '9'], { handler, from: '+919845060019' }));
      expect(nine.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
      // The doctor choice failing every time goes round as before F5, until the caller hangs up.
      const round = await quietly(() => phoneCall(clinic, ['1', ...times(6, '1')], { handler: failing(['doctor'], 500, { handler }), from: '+919845060022' }));
      expect(branches(round.events)).toEqual(['language 200', ...rounds(6, 'doctor 500', 'reception 302')]);
      expect(round.end).toEqual({ type: 'hangup', reason: 'caller' });
      const booked = await old.db.query(`SELECT token, status FROM appointments WHERE business_id = $1`, [clinic.businessId]);
      expect(booked.rows).toEqual([{ token: 18, status: 'booked' }]);
    } finally {
      await app.settle();
      await old.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
  // ---------- F5.1: a booking saved before its answer was lost, and requests that arrive out of date ----------

  it("reads back a booking its booking choice saved before failing, instead of counting a second failure (F5.1)", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const from = '+919845060030';
    // The first booking choice fails before reaching the API (2 halves counted at the check). The second books
    // token 18, then the update recording its answer on the call fails, so the choice answers 500 with steps unmoved.
    const handler = failing(['choice'], 500, { count: 1, handler: failingStatement(BOOKING_STATE, 1) });
    const [call, lines] = await logged(() => phoneCall(a, ['1', '1', '1', '1', '', ''], { handler, from }));
    expect(branches(call.events)).toEqual(['language 200', 'doctor 200', 'choice 500', 'reception 302', 'choice 500', 'reception 302', 'choice 200', 'call-end 200']);
    // Not put through: the offer reads the booking back (F4), then the read-back step does.
    const offers = visits(call).filter((line) => line.startsWith('offer: '));
    expect(offers).toEqual([expect.stringMatching(/^offer: For Doctor .+?, the next available token is number 18,/), offers[0], expect.stringMatching(/^offer: Your token with Doctor .+? is booked\. Token number 18,/)]);
    expect(visits(call).at(-1)).toMatch(/^booked: Your token with Doctor .+? is booked\. Token number 18,/);
    expect(call.end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(lines.filter((line) => line.includes('has a booking although its booking choice recorded no answer'))).toHaveLength(1);
    expect(await stateOf(call.call.callSid)).toMatchObject({ unanswered_menus: 2, reception_attempts: 0, wants_reception: false });
    await app.settle();
    // One booking, one confirmation recorded and one SMS sent.
    expect(await appointments(a)).toEqual([expect.objectContaining({ token: 18, phone: from, status: 'booked' })]);
    expect(await smsRecorded(a)).toBe(1);
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('still puts the caller through after a second failure when the booking choice failed before saving a booking (F5.1)', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    // As above, except that the second booking choice fails inside the booking itself: nothing is saved.
    const handler = failing(['choice'], 500, { count: 1, handler: failingBooking(1) });
    const call = await quietly(() => phoneCall(a, ['1', '1', '1', '1'], { handler, from: '+919845060031' }));
    expect(branches(call.events)).toEqual(['language 200', 'doctor 200', 'choice 500', 'reception 302', 'choice 500', 'reception 200']);
    expect(call.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await appointments(a)).toEqual([]);
    expect(await smsRecorded(a)).toBe(0);
    expect(await stateOf(call.call.callSid)).toMatchObject({ unanswered_menus: 4, menu_steps: MENU_COUNTED + 1 });
  });

  it("never lets another clinic's booking stop a call from being put through: the booking is looked for by the call's own clinic and CallSid (F5.1)", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const b = await clinicWith(B_RECEPTION);
    const stuck = newCallSid();
    // A booking at clinic B that carries A's CallSid (not something calls can make: it tests the lookup's scope).
    await app.t.db.query(
      `INSERT INTO appointments (business_id, doctor_id, appt_date, token, starts_at, ends_at, phone, channel, call_sid)
       VALUES ($1, $2, '2026-10-16', 30, now() + interval '1 day', now() + interval '1 day 15 minutes', '+919811111111', 'phone', $3)`,
      [b.businessId, Object.values(b.doctors)[0], stuck],
    );
    const call = await quietly(() => phoneCall(a, ['1', '1', '1', '1'], { handler: failing(['choice'], 500), callSid: stuck, from: '+919845060032' }));
    expect(branches(call.events)).toEqual(['language 200', 'doctor 200', 'choice 500', 'reception 302', 'choice 500', 'reception 200']);
    expect(call.end).toEqual({ type: 'connect', to: [A_RECEPTION] });
    expect(await appointments(a)).toEqual([]);
  });

  it("doesn't let a menu request held up until after the caller's next answer make that answer look unanswered (F5.1, a held statement)", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const call = { callSid: newCallSid(), from: '+919845060033', to: a.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '1');
    expect(await wordsOfMenu(await request(app.handler, call, 'doctors'))).toMatch(DOCTOR_MENU); // the copy Exotel used
    // The first request for that menu loaded the call, then was held before its count; the caller pressed 7 meanwhile.
    const held = heldAt(MENU_COUNT);
    const [late, lines] = await logged(async () => {
      const pending = request(held.handler, call, 'doctors');
      await held.reached;
      expect((await request(app.handler, call, 'doctor', '7')).status).toBe(302);
      held.release();
      return pending;
    });
    expect(late.status).toBe(200);
    expect(lines.filter((line) => line.includes('changed after this menu was asked for'))).toHaveLength(1);
    expect(await stateOf(call.callSid)).toMatchObject({ steps: 1, menu_steps: 0, unanswered_menus: 0 });
    // The reception check after the 7: nothing counted. The next menu, then one real failure: the menu again.
    expect((await request(app.handler, call, 'reception')).status).toBe(302);
    expect(await stateOf(call.callSid)).toMatchObject({ menu_steps: 0, unanswered_menus: 0 });
    await request(app.handler, call, 'doctors');
    expect((await quietly(() => request(app.handler, call, 'reception'))).status).toBe(302);
    expect(await stateOf(call.callSid)).toMatchObject({ unanswered_menus: 2 });
  });

  it('counts nothing for a reception check held up until the caller had answered and reached the next menu (F5.1, a held statement)', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const call = { callSid: newCallSid(), from: '+919845060034', to: a.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '1');
    await request(app.handler, call, 'doctors');
    // The doctor choice failed (no request reached the API). The check loaded the call, then was held before its
    // count; Exotel went back to the doctor menu, the caller chose a doctor and heard the token offer.
    const held = heldAt(CHECK_COUNT);
    const [late, lines] = await logged(async () => {
      const pending = request(held.handler, call, 'reception');
      await held.reached;
      await request(app.handler, call, 'doctors');
      expect((await request(app.handler, call, 'doctor', '1')).status).toBe(200);
      expect(await wordsOfMenu(await request(app.handler, call, 'offer'))).toMatch(OFFER_18);
      held.release();
      return pending;
    });
    expect(late.status).toBe(302);
    expect(lines.filter((line) => line.includes('changed after this reception check was asked for'))).toHaveLength(1);
    expect(await stateOf(call.callSid)).toMatchObject({ steps: 1, menu_steps: 1, unanswered_menus: 0 });
    // One real failure of the booking choice: the offer again, not the reception.
    expect((await quietly(() => request(app.handler, call, 'reception'))).status).toBe(302);
    expect(await stateOf(call.callSid)).toMatchObject({ unanswered_menus: 2, menu_steps: MENU_COUNTED + 1 });
  });

  it("lets the caller's next answer undo a late reception check that counted the menu they were hearing, and counts that menu once if it does fail (F5.1, sequential)", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    for (const next of ['Next', 'fails'] as const) {
      const call = { callSid: newCallSid(), from: '+919845060035', to: a.exophone };
      await request(app.handler, call, 'menu');
      await request(app.handler, call, 'language', '1');
      await request(app.handler, call, 'doctors');
      expect((await quietly(() => request(app.handler, call, 'reception'))).status, next).toBe(302); // a doctor failure: 2
      await request(app.handler, call, 'doctors');
      expect((await request(app.handler, call, 'doctor', '1')).status, next).toBe(200);
      await request(app.handler, call, 'offer'); // an answer since: back to 0
      // A copy of the first check arrives whole only now: it counts the offer the caller is hearing.
      expect((await quietly(() => request(app.handler, call, 'reception'))).status, next).toBe(302);
      expect(await stateOf(call.callSid), next).toMatchObject({ steps: 1, menu_steps: MENU_COUNTED + 1, unanswered_menus: 2 });
      if (next === 'Next') {
        // The caller presses 2: an answer, so the count starts again; then one real failure is retried.
        expect((await request(app.handler, call, 'choice', '2')).status).toBe(302);
        expect((await request(app.handler, call, 'reception')).status).toBe(302);
        await request(app.handler, call, 'offer');
        expect(await stateOf(call.callSid)).toMatchObject({ steps: 2, menu_steps: 2, unanswered_menus: 0 });
        expect((await quietly(() => request(app.handler, call, 'reception'))).status).toBe(302);
        expect(await stateOf(call.callSid)).toMatchObject({ unanswered_menus: 2 });
      } else {
        // The booking choice does fail: its check finds the offer counted already and adds nothing. A second
        // failure in a row then puts the caller through.
        expect((await request(app.handler, call, 'reception')).status).toBe(302);
        expect(await stateOf(call.callSid)).toMatchObject({ unanswered_menus: 2 });
        await request(app.handler, call, 'offer');
        expect((await quietly(() => request(app.handler, call, 'reception'))).status).toBe(200);
        expect(await stateOf(call.callSid)).toMatchObject({ unanswered_menus: 4 });
      }
    }
  });

  it('still retries one failure when a copy of the menu arrives late, after the reception check counted it (F5.1, sequential)', async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const call = { callSid: newCallSid(), from: '+919845060036', to: a.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '1');
    await request(app.handler, call, 'doctors');
    expect((await quietly(() => request(app.handler, call, 'reception'))).status).toBe(302); // a doctor failure: 2
    await quietly(() => request(app.handler, call, 'doctors')); // the late copy of that first menu
    // The next menu looks asked for again (3 halves), but is still the menu, not the hold message.
    expect(await wordsOfMenu(await quietly(() => request(app.handler, call, 'doctors')))).toMatch(DOCTOR_MENU);
    expect(await stateOf(call.callSid)).toMatchObject({ unanswered_menus: 3, reception_attempts: 0 });
    // A second real failure puts the caller through.
    expect((await quietly(() => request(app.handler, call, 'reception'))).status).toBe(200);
  });

  it("can't tell a copy of a menu that arrives whole after the caller's next answer from that answer's next menu: the answer then counts as unanswered (a known limit)", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await clinicWith(A_RECEPTION);
    const call = { callSid: newCallSid(), from: '+919845060037', to: a.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '1');
    await request(app.handler, call, 'doctors'); // the copy Exotel used
    expect((await request(app.handler, call, 'doctor', '7')).status).toBe(302);
    // The first request for the menu arrives only now, whole: it loads the call as it is after the 7, as the
    // menu after the 7 would, and records itself as that menu. Nothing in Exotel's request tells them apart.
    await request(app.handler, call, 'doctors');
    expect((await quietly(() => request(app.handler, call, 'reception'))).status).toBe(302);
    expect(await stateOf(call.callSid)).toMatchObject({ steps: 1, unanswered_menus: 2 });
    // So one real failure after it puts the caller through: early by one failure, and still only to their own
    // clinic's reception.
    await request(app.handler, call, 'doctors');
    expect((await quietly(() => request(app.handler, call, 'reception'))).status).toBe(200);
    const connect = await request(app.handler, call, 'connect');
    expect(((await connect.json()) as { destination: { numbers: string[] } }).destination.numbers).toEqual([A_RECEPTION]);
  });

});

describe('the Exotel requests', () => {
  it("parses Exotel's quoted keys and never books twice when a request is repeated", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const call = { callSid: newCallSid(), from: CALLER, to: clinic.exophone };
    expect((await request(app.handler, call, 'menu')).status).toBe(200);
    expect((await request(app.handler, call, 'language', '')).status).toBe(302);
    const offer = await request(app.handler, call, 'offer');
    expect(await offer.json()).toMatchObject({ max_input_digits: 1, finish_on_key: '', input_timeout: 6, repeat_menu: 2 });
    expect((await request(app.handler, call, 'choice', '1')).status).toBe(200);
    expect((await request(app.handler, call, 'choice', '1')).status).toBe(200);
    expect(await appointments(clinic)).toHaveLength(1);
    const smsBefore = app.sms.sent.length;
    expect((await request(app.handler, call, 'booked')).status).toBe(200);
    app.sms.endCall(call.callSid);
    await app.settle();
    expect(app.sms.sent.length - smsBefore).toBe(1);
  });

  it('books once and sends one SMS when Exotel sends the same key press twice at the same moment', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const call = { callSid: newCallSid(), from: '+919845000024', to: clinic.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '');
    await request(app.handler, call, 'offer');
    const answers = await Promise.all([request(app.handler, call, 'choice', '1'), request(app.handler, call, 'choice', '1')]);
    expect(answers.map((res) => res.status)).toContain(200);
    expect((await request(app.handler, call, 'booked')).status).toBe(200);
    app.sms.endCall(call.callSid);
    await app.settle();
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ phone: call.from, status: 'booked', sms_status: 'accepted' })]);
    expect(app.sms.to(call.from)).toHaveLength(1);
  });

  it('answers the Gather and Connect steps with exactly the Content-Type Exotel documents', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { receptionPhone: '+919800000042' });
    const call = { callSid: newCallSid(), from: CALLER, to: clinic.exophone };
    const gather = await request(app.handler, call, 'menu');
    const connect = await request(app.handler, call, 'connect');
    for (const res of [gather, connect]) {
      expect(res.status).toBe(200);
      // Exotel's Gather and Connect documentation names `application/json`, without `; charset=utf-8`.
      expect(res.headers.get('content-type')).toBe('application/json');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
    expect(await gather.json()).toEqual({
      gather_prompt: { audio_url: expect.stringMatching(/^https:\/\/kartha\.test\/api\/voice\/[0-9a-f]{64}\.wav$/) },
      max_input_digits: 1,
      finish_on_key: '',
      input_timeout: 5,
      repeat_menu: 1,
    });
    expect(await connect.json()).toEqual({ destination: { numbers: ['+919800000042'] }, max_ringing_duration: 45 });
  });

  it('answers 404 to a wrong secret, an unknown number, a hidden caller, a clinic with booking off, or no secret set', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const off = await createClinic(app.t.db, { settings: { booking_enabled: false } });
    const call = (to = clinic.exophone, from = CALLER) => ({ callSid: newCallSid(), from, to });
    expect((await request(app.handler, call(), 'menu', null, 'wrong-secret-wrong-secret-wrong-secret')).status).toBe(404);
    expect((await request(app.handler, call(), 'not-a-step')).status).toBe(404);
    expect((await request(app.handler, call('+918047999999'), 'menu')).status).toBe(404);
    expect((await request(app.handler, call(clinic.exophone, ''), 'menu')).status).toBe(404);
    expect((await request(app.handler, call(off.exophone), 'menu')).status).toBe(404);
    expect((await request(app.handler, call(), 'offer')).status).toBe(404); // no call started
    const noSecret = app.withConfig({ booking: { ...app.config.booking, exotelWebhookSecret: null } });
    expect((await request(noSecret, call(), 'menu')).status).toBe(404);
    // Exotel's failure branch puts the caller through to reception, when there is one to find.
    expect((await phoneCall({ ...clinic, exophone: '+918047999999' }, [''])).end).toEqual({ type: 'hangup', reason: 'no_reception' });
  });

  it("refuses a step that names a different clinic's number than the call's", async () => {
    clock = ist('2026-10-15 18:05');
    const a = await createClinic(app.t.db);
    const b = await createClinic(app.t.db);
    const call = { callSid: newCallSid(), from: CALLER, to: a.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '');
    expect((await request(app.handler, { ...call, to: b.exophone }, 'offer')).status).toBe(404);
    expect((await request(app.handler, { ...call, to: b.exophone }, 'menu')).status).toBe(404);
    expect((await request(app.handler, { ...call, to: b.exophone }, 'choice', '1')).status).toBe(404);
    expect((await request(app.handler, { ...call, to: b.exophone }, 'call-end')).status).toBe(404);
    expect(await appointments(b)).toEqual([]);
    expect(await appointments(a)).toEqual([]);
  });

  it("finds the clinic by To when Exotel's CallTo is another number, and falls back to CallTo", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const step = (callSid: string, name: ExotelStep, digits: string | null, change: Record<string, string | null>) => {
      const query = exotelQuery({ callSid, from: CALLER, to: clinic.exophone }, digits);
      for (const [key, value] of Object.entries(change)) {
        if (value === null) query.delete(key);
        else query.set(key, value);
      }
      return app.handler(new Request(`${ORIGIN}/api/exotel/${EXOTEL_SECRET}/${name}?${query}`));
    };
    // Live calls to a trial ExoPhone can carry another Exotel number in CallTo; To is the number dialled.
    const call = newCallSid();
    expect((await step(call, 'menu', null, { CallTo: '08047999999' })).status).toBe(200);
    expect((await step(call, 'language', '', { CallTo: '08047999999' })).status).toBe(302);
    // Without To, CallTo still names the clinic.
    expect((await step(newCallSid(), 'menu', null, { To: null })).status).toBe(200);
    expect((await step(newCallSid(), 'menu', null, { To: '' })).status).toBe(200);
  });

  it('keeps the secret out of error logs', async () => {
    const clinic = await createClinic(app.t.db);
    const call = { callSid: newCallSid(), from: CALLER, to: clinic.exophone };
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    try {
      const broken = app.withConfig({});
      await app.t.db.query(`ALTER TABLE call_sessions RENAME TO call_sessions_hidden`);
      try {
        expect((await request(broken, call, 'menu')).status).toBe(500);
      } finally {
        await app.t.db.query(`ALTER TABLE call_sessions_hidden RENAME TO call_sessions`);
      }
    } finally {
      console.error = original;
    }
    expect(logged.join('\n')).toContain('/api/exotel/[secret]/menu');
    expect(logged.join('\n')).not.toContain(EXOTEL_SECRET);
  });
});

/**
 * The greeting's housekeeping (one greeting in 20 deletes calls older than two days and voice audio unused for long)
 * runs after the greeting has answered: Exotel waits at most 5 seconds for the greeting, and a failure in the
 * housekeeping must not turn a caller away.
 */
describe("the greeting's housekeeping", () => {
  const CLEANUP = 'DELETE FROM call_sessions WHERE created_at <';

  it('deletes old calls only after the greeting has answered, and never fails the greeting', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const old = new Date(clock.getTime() - 3 * 86_400_000);
    await app.t.db.query(`INSERT INTO call_sessions (call_sid, business_id, caller_phone, created_at, updated_at) VALUES ('old-call-0001', $1, '+919845091001', $2, $2)`, [clinic.businessId, old]);
    const oldCalls = async () => (await app.t.db.query(`SELECT 1 FROM call_sessions WHERE call_sid = 'old-call-0001'`)).rows.length;
    const greet = async (handler: ApiHandler, from: string) => {
      const call = { callSid: newCallSid(), from, to: clinic.exophone };
      const random = vi.spyOn(Math, 'random').mockReturnValue(0); // this greeting is one of the 20
      try {
        return await request(handler, call, 'menu');
      } finally {
        random.mockRestore();
      }
    };

    // The housekeeping fails: the caller still hears the greeting, and the failure stays in the deferred work (in
    // production it is logged there: app.ts).
    const db = app.t.db;
    const query = ((sql: string, params?: unknown[]) => (sql.startsWith(CLEANUP) ? Promise.reject(new Error('test: the housekeeping fails')) : db.query(sql, params))) as Database['query'];
    const failing = createApp({ ...app.deps, db: { ...db, query } as Database });
    expect((await greet(failing, '+919845091002')).status).toBe(200);
    expect(app.pendingWork()).toBe(1);
    await expect(app.settle()).rejects.toThrow('test: the housekeeping fails');
    expect(await oldCalls()).toBe(1);

    // It works: nothing is deleted before the answer, and the old call is gone once the deferred work has run.
    expect((await greet(app.handler, '+919845091003')).status).toBe(200);
    expect(await oldCalls()).toBe(1);
    await app.settle();
    expect(await oldCalls()).toBe(0);
  });
});

describe('confirmations', () => {
  it('sends nothing to a landline, and the read-back promises no message', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    // A Delhi landline. (A Bengaluru one, +9180…, can't be told apart from a mobile by its digits.)
    const landline = '+911123456789';
    const { words: heard } = await phoneCall(clinic, ['1', '1', ''], { from: landline });
    expect(heard[2]).toBe(
      'Your token with Doctor Ramesh Kumar, General physician, is booked. Token number 18, today, Thursday 15 October, from 6:15 to 6:30 PM. Once again, your token number is 18. Thank you for calling.',
    );
    await app.settle();
    expect(app.sms.to(landline)).toEqual([]);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ phone: landline, sms_status: 'skipped', whatsapp_status: null })]);
  });

  it('sends nothing to a foreign mobile or a caller number it cannot read as Indian, and promises nothing; the booking stands', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    // A UK mobile as E.164, the same with an international prefix, and a short caller ID: each kept as Exotel sent it.
    const callers = ['+447700900123', '00447700900123', '12345678'];
    for (const from of callers) {
      const { words: heard } = await phoneCall(clinic, ['1', '1', ''], { from });
      expect(heard[2], from).toMatch(/^Your token with Doctor .+? is booked\. .* Once again, your token number is \d+\. Thank you for calling\.$/);
      expect(heard[2], from).not.toContain('SMS');
    }
    await app.settle();
    for (const from of callers) expect(app.sms.to(from), from).toEqual([]);
    expect(await appointments(clinic)).toEqual(callers.map((phone) => expect.objectContaining({ phone, status: 'booked', sms_status: 'skipped' })));
    const { rows } = await app.t.db.query(`SELECT count(*)::int AS n FROM sms_messages WHERE business_id = $1`, [clinic.businessId]);
    expect(rows[0].n).toBe(0);
  });

  it('records a refused SMS as failed; the booking stands', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    app.sms.failNext();
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(' '));
    try {
      await phoneCall(clinic, ['1', '1', ''], { from: '+919845000002' });
      await app.settle();
    } finally {
      console.warn = warn;
    }
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'failed', whatsapp_status: null })]);
    expect(warnings.join('\n')).toMatch(/SMS confirmation not accepted \(http_400\)/);
    expect(warnings.join('\n')).not.toContain('9845000002');
  });

  it('claims each booking once, so a second trigger sends nothing', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const from = '+919845000005';
    await phoneCall(clinic, ['1', '1', ''], { from });
    await app.settle();
    expect(app.sms.to(from)).toHaveLength(1);
    const { rows } = await app.t.db.query<{ id: string }>(`SELECT id FROM appointments WHERE business_id = $1`, [clinic.businessId]);
    expect(await queueBookingConfirmation(app.deps, clinic.businessId, rows[0].id)).toBeNull();
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('promises the SMS only when booking SMS is set up', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const { words: heard } = await phoneCall(clinic, ['1', '1', ''], { from: '+919845000003' });
    expect(heard[2]).toContain('We will send these details to your phone by SMS.');
    await app.settle();
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ sms_status: 'accepted' })]);

    const none = app.withConfig({ notify: { ...app.config.notify, bookingSms: null } });
    const other = await phoneCall(clinic, ['1', '1', ''], { handler: none, from: '+919845000004' });
    expect(other.words[2]).not.toContain('We will send');
    await app.settle();
  });

  it('never sends or promises WhatsApp, even with the old WhatsApp variables still set', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    // The real settings loader, given booking SMS (switched on) and every variable the removed WhatsApp code used.
    const env: Record<string, string> = {
      ...BOOKING_SMS_SETTINGS,
      BOOKING_SMS_ENABLED: 'true',
      WHATSAPP_ACCESS_TOKEN: 'EAAG-old-token',
      WHATSAPP_PHONE_NUMBER_ID: '100000000000001',
      WHATSAPP_BOOKING_TEMPLATE: 'booking_confirmed',
      WHATSAPP_TEMPLATE_LANGUAGES: 'en,kn,hi',
      WHATSAPP_GRAPH_VERSION: 'v24.0',
    };
    const problems: string[] = [];
    const notify = loadNotifyConfig((name) => env[name], problems);
    expect(problems).toEqual([]);
    // Every request the app makes goes through here: only Exotel answers.
    const requested: string[] = [];
    const network: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      return app.sms.fetch(input, init);
    };
    const handler = createApp({ ...app.deps, config: { ...app.config, notify }, notify: createNotifier(notify, network) });
    const from = '+919845000006';
    const { call, words: heard } = await phoneCall(clinic, ['1', '1', ''], { handler, from });
    expect(heard[2]).toContain('We will send these details to your phone by SMS.');
    expect(heard.join(' ')).not.toMatch(/whatsapp/i);
    await app.settle();
    // Exotel's Call Details (has the call ended?), then the SMS: nothing else.
    expect(requested).toEqual([`https://api.exotel.com/v1/Accounts/kartha_test/Calls/${call.callSid}.json`, 'https://api.exotel.com/v1/Accounts/kartha_test/Sms/send']);
    expect(app.sms.to(from)).toHaveLength(1);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'accepted', whatsapp_status: null })]);
  });

  it('sends no SMS and promises none while booking SMS is switched off or not fully set up; the booking stands', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { settings: { max_bookings_per_phone_per_day: 10 } });
    const cases: [string, Record<string, string>, object][] = [
      ['every setting, switch not set (the default)', BOOKING_SMS_SETTINGS, { enabled: false, configured: true }],
      [
        'switched on, category not confirmed yet',
        { ...BOOKING_SMS_SETTINGS, BOOKING_SMS_ENABLED: 'true', EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: '' },
        { enabled: true, configured: false, missing: ['EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY'] },
      ],
      ['switched on, no Exotel key or token', { ...BOOKING_SMS_SETTINGS, BOOKING_SMS_ENABLED: 'true', EXOTEL_API_KEY: '', EXOTEL_API_TOKEN: '' }, { enabled: true, configured: false, missing: ['EXOTEL_API_KEY', 'EXOTEL_API_TOKEN'] }],
      ['every setting, switched off', { ...BOOKING_SMS_SETTINGS, BOOKING_SMS_ENABLED: 'false' }, { enabled: false, configured: true }],
      ['switched on, no DLT entity id', { ...BOOKING_SMS_SETTINGS, BOOKING_SMS_ENABLED: 'true', EXOTEL_DLT_ENTITY_ID: '' }, { enabled: true, configured: false, missing: ['EXOTEL_DLT_ENTITY_ID'] }],
      [
        'switched on, template not approved yet',
        { ...BOOKING_SMS_SETTINGS, BOOKING_SMS_ENABLED: 'true', EXOTEL_DLT_BOOKING_TEMPLATE_ID: 'pending', EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: '' },
        {
          enabled: true,
          configured: false,
          missing: ['EXOTEL_DLT_BOOKING_TEMPLATE_TEXT'],
          problems: ["EXOTEL_DLT_BOOKING_TEMPLATE_ID must be the booking template's DLT content template ID: digits only."],
        },
      ],
    ];
    for (const [label, env, health] of cases) {
      const { handler, requested } = appWithSettings(env);
      expect((await app.browser().use(handler).get('/api/health')).body.notify.bookingSms, label).toEqual(health);
      const { words: heard } = await phoneCall(clinic, ['1', '1', ''], { handler, from: '+919845000021' });
      expect(heard[2], label).toMatch(/^Your token with Doctor .+? is booked\. Token number \d+, .* Once again, your token number is \d+\. Thank you for calling\.$/);
      expect(heard[2], label).not.toContain('SMS');
      await app.settle();
      expect(requested, label).toEqual([]);
    }
    expect(app.sms.to('+919845000021')).toEqual([]);
    expect(await appointments(clinic)).toEqual(cases.map(() => expect.objectContaining({ phone: '+919845000021', status: 'booked', sms_status: 'skipped' })));
  });

  it('sends the SMS with exactly the approved settings once switched on', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Riverside Clinic' });
    const problems: string[] = [];
    const notify = loadNotifyConfig((name) => ({ ...BOOKING_SMS_SETTINGS, BOOKING_SMS_ENABLED: 'true', EXOTEL_SMS_FROM: 'KRTHAX' })[name], problems);
    const handler = createApp({ ...app.deps, config: { ...app.config, notify }, notify: createNotifier(notify, app.sms.fetch) });
    expect((await app.browser().use(handler).get('/api/health')).body.notify.bookingSms).toEqual({ enabled: true, configured: true });
    const from = '+919845000022';
    const { words: heard } = await phoneCall(clinic, ['1', '1', ''], { handler, from });
    expect(heard[2]).toContain('We will send these details to your phone by SMS.');
    await app.settle();
    const [sms] = app.sms.to(from);
    expect(sms.url).toBe('https://api.exotel.com/v1/Accounts/kartha_test/Sms/send');
    expect(Object.fromEntries(sms.form)).toEqual({
      From: 'KRTHAX',
      To: from,
      Body: 'Token 18 with Dr. Ramesh Kumar at Riverside Clinic is booked for Thu 15 Oct, 6:15-6:30 PM. Please come 10 minutes early. -Kartha',
      DltEntityId: '1101000000000000001',
      DltTemplateId: '1107000000000000002',
      SmsType: 'transactional',
      Priority: 'normal',
    });
    expect(app.sms.to(from)).toHaveLength(1);
  });

  it('sends no SMS, and promises none, when a name is written in another script than the plain-text template', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'ಸನ್‌ರೈಸ್ ಕ್ಲಿನಿಕ್' });
    const from = '+919845000023';
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(' '));
    try {
      const { words: heard } = await phoneCall(clinic, ['1', '1', ''], { from });
      expect(heard[2]).toMatch(/^Your token with Doctor .+? is booked\./);
      expect(heard[2]).not.toContain('SMS');
      await app.settle();
    } finally {
      console.warn = warn;
    }
    expect(app.sms.to(from)).toEqual([]);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ status: 'booked', sms_status: 'skipped' })]);
    expect(warnings.join('\n')).toMatch(/SMS confirmation not sent \(not_plain_text/);
    expect(warnings.join('\n')).not.toContain('9845000023');
  });

  it('keeps what earlier bookings recorded about WhatsApp, and records nothing for new ones', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    await phoneCall(clinic, ['1', '1', ''], { from: '+919845000007' });
    await app.settle();
    // A booking from before 31 Oct 2026 may hold a WhatsApp result; nothing changes or clears it.
    await app.t.db.query(`UPDATE appointments SET whatsapp_status = 'accepted', whatsapp_ref = 'wamid.before' WHERE business_id = $1`, [clinic.businessId]);
    await phoneCall(clinic, ['1', '1', ''], { from: '+919845000008' });
    await app.settle();
    const { rows } = await app.t.db.query(
      `SELECT phone, status, sms_status, whatsapp_status, whatsapp_ref FROM appointments WHERE business_id = $1 ORDER BY appt_date, token`,
      [clinic.businessId],
    );
    expect(rows).toEqual([
      { phone: '+919845000007', status: 'booked', sms_status: 'accepted', whatsapp_status: 'accepted', whatsapp_ref: 'wamid.before' },
      { phone: '+919845000008', status: 'booked', sms_status: 'accepted', whatsapp_status: null, whatsapp_ref: null },
    ]);
  });
});

describe('the language menu', () => {
  const sessionLanguage = async (callSid: string) =>
    (await app.t.db.query<{ language: string }>(`SELECT language FROM call_sessions WHERE call_sid = $1`, [callSid])).rows[0]?.language;
  const greeting = async (clinic: TestClinic, handler = app.handler) => (await request(handler, { callSid: newCallSid(), from: CALLER, to: clinic.exophone }, 'menu')).json();
  const AUDIO_URL = /^https:\/\/kartha\.test\/api\/voice\/[0-9a-f]{64}\.wav$/;

  it('offers each language in that language, by its own voice, and waits 5 seconds for one key', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Kartha Demo Clinic', doctors: twoDoctors });
    const sent = app.tts.requests.length;
    const answer = await greeting(clinic);
    expect(answer).toEqual({ gather_prompt: { audio_url: expect.stringMatching(AUDIO_URL) }, max_input_digits: 1, finish_on_key: '', input_timeout: 5, repeat_menu: 1 });
    expect(await listen(answer.gather_prompt.audio_url)).toEqual([
      'en: Welcome to Kartha Demo Clinic.',
      'en: For English, press 1.',
      'kn: ಕನ್ನಡಕ್ಕಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.',
      'hi: हिंदी के लिए तीन दबाएँ।',
    ]);
    // English went to Google's English voice (Indian English, female) at its own speed and pitch, as
    // SSML; Kannada and Hindi to Kore in their own language, as plain text, as before.
    expect(app.tts.sentences.slice(sent)).toEqual([
      'en-IN-Wavenet-A: Welcome to Kartha Demo Clinic.',
      'en-IN-Wavenet-A: For English, press 1.',
      'kn-IN-Chirp3-HD-Kore: ಕನ್ನಡಕ್ಕಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.',
      'hi-IN-Chirp3-HD-Kore: हिंदी के लिए तीन दबाएँ।',
    ]);
    const [welcome, , kannada] = app.tts.requests.slice(sent).map((r) => r.body);
    expect(welcome).toEqual({
      input: { ssml: '<speak>Welcome to Kartha Demo Clinic.</speak>' },
      voice: { languageCode: 'en-IN', name: 'en-IN-Wavenet-A' },
      audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 8000, speakingRate: 0.92, pitch: -1 },
    });
    expect(kannada).toEqual({ input: { text: 'ಕನ್ನಡಕ್ಕಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.' }, voice: { languageCode: 'kn-IN', name: 'kn-IN-Chirp3-HD-Kore' }, audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 8000 } });

    // The next caller hears the same file, made once. Pressing nothing plays it once more, then English.
    const silent = await phoneCall(clinic, ['', '']);
    expect(app.tts.sentences.slice(sent + 4).filter((s) => s.endsWith('Welcome to Kartha Demo Clinic.'))).toEqual([]);
    expect(silent.said.slice(0, 2)).toEqual([answer.gather_prompt.audio_url, answer.gather_prompt.audio_url]);
    expect(silent.words[2]).toMatch(/^Please choose your doctor\./);
    expect(await sessionLanguage(silent.call.callSid)).toBe('en');
  });

  it('without Google set up, offers no language it could not speak: the English greeting just plays', async () => {
    clock = ist('2026-10-15 18:05');
    const english = app.withConfig({ booking: { ...app.config.booking, voice: null, voiceMissing: ['GOOGLE_TTS_API_KEY'] } });
    const clinic = await createClinic(app.t.db, { name: 'Kartha Demo Clinic', doctors: twoDoctors });
    const sent = app.tts.requests.length;
    // As before the language menu existed: "Welcome to …", then on after 1 second.
    expect(await greeting(clinic, english)).toEqual({ gather_prompt: { text: 'Welcome to Kartha Demo Clinic.' }, max_input_digits: 1, finish_on_key: '', input_timeout: 1, repeat_menu: 0 });
    for (const key of ['1', '2', '3']) {
      const { call, said: heard } = await phoneCall(clinic, [key, '9'], { handler: english });
      expect(await sessionLanguage(call.callSid), key).toBe('en');
      expect(heard[1]).toMatch(/^Please choose your doctor\./);
    }
    expect(app.tts.requests.length).toBe(sent);
    expect((await app.browser().use(english).get('/api/health')).body.booking.voice).toEqual({ configured: false, missing: ['GOOGLE_TTS_API_KEY'], languages: ['en'] });
  });

  it('greets in English only when the greeting can’t be made right now', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Hillside Clinic' });
    app.tts.failNext();
    try {
      expect((await greeting(clinic)).gather_prompt).toEqual({ text: 'Welcome to Hillside Clinic.' });
    } finally {
      app.tts.restore();
    }
    // Once Google answers again, the next caller gets the language menu.
    expect((await greeting(clinic)).gather_prompt).toEqual({ audio_url: expect.stringMatching(AUDIO_URL) });
  });

  it('keeps the language chosen with 1, 2 or 3 for the rest of the call and its booking', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    const choices = [
      { key: '1', language: 'en', from: '+919845100001' },
      { key: '2', language: 'kn', from: '+919845100002' },
      { key: '3', language: 'hi', from: '+919845100003' },
    ];
    for (const { key, language, from } of choices) {
      const { call, said: heard, words, events } = await phoneCall(clinic, [key, '1', '1', ''], { from });
      expect(events).toContainEqual({ type: 'branch', step: 'language', status: 200 });
      expect(await sessionLanguage(call.callSid)).toBe(language);
      if (language === 'en') expect(words.slice(1).map((h) => h.slice(0, 30))).toEqual(['Please choose your doctor. For', 'For Doctor Ramesh Kumar, Gener', 'Your token with Doctor Ramesh ']);
      // Every later prompt is audio, and every sentence in it is in the chosen language, except the doctors' names (the
      // doctor menu's, and the one doctor named by the offer and the read-back), which the English voice reads.
      const names = ['en: Doctor Ramesh Kumar, General physician.', "en: Doctor Priya Rao, Children's doctor."];
      for (const url of heard.slice(1)) {
        expect(url).toMatch(AUDIO_URL);
        const sentences = await listen(url);
        expect(sentences.filter((s) => !s.startsWith(`${language}: `) && !names.includes(s)), url).toEqual([]);
        if (language !== 'en') expect(sentences.filter((s) => names.includes(s)), url).toEqual(url === heard[1] ? names : [names[0]]);
      }
    }
    expect((await appointments(clinic)).map((a) => [a.phone, a.token, a.language])).toEqual(choices.map((c, i) => [c.from, 18 + i, c.language]));

    // With one doctor the language step skips the doctor menu, and still keeps the choice.
    const single = await createClinic(app.t.db);
    const { call, said: heard } = await phoneCall(single, ['3', '1', ''], { from: '+919845100004' });
    expect((await listen(heard[1])).slice(0, 2)).toEqual(['en: Doctor Ramesh Kumar, General physician.', 'hi: अगला उपलब्ध टोकन नंबर 18 है।']);
    expect(await sessionLanguage(call.callSid)).toBe('hi');
    expect(await appointments(single)).toEqual([expect.objectContaining({ token: 18, language: 'hi' })]);
  });

  it('goes on in English after a key that is not on the menu', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    for (const digits of [null, '', '0', '4', '9', '*', '#']) {
      const call = { callSid: newCallSid(), from: CALLER, to: clinic.exophone };
      expect((await request(app.handler, call, 'menu')).status).toBe(200);
      expect((await request(app.handler, call, 'language', digits)).status, String(digits)).toBe(200);
      expect(await sessionLanguage(call.callSid), String(digits)).toBe('en');
    }
  });
});

describe('a call in English', () => {
  /** The voices in an audio prompt, by Google voice name. */
  const voicesIn = async (url: string) => {
    const res = await app.handler(new Request(`${ORIGIN}${new URL(url).pathname}`));
    return new Set(heardIn(new Uint8Array(await res.arrayBuffer())).map((sentence) => sentence.voice));
  };

  it('speaks every English prompt in en-IN-Wavenet-A: menus, offers, "no more", "no free tokens", the limit and the read-back', async () => {
    clock = ist('2026-10-15 19:20');
    const clinic = await createClinic(app.t.db, { settings: { booking_days: 1 } });
    // Offers, "no more tokens", the first offer again, booked and read back.
    const walk = await phoneCall(clinic, ['1', '2', '2', '1', '1', ''], { from: '+919845300001' });
    expect(walk.words.slice(1, 5).map((text) => /number (\d+)|no more/.exec(text)?.[0])).toEqual(['number 23', 'number 24', 'no more', 'number 23']);
    // "No free tokens" (nothing is left at 19:50) and the per-number limit.
    clock = ist('2026-10-15 19:50');
    const full = await phoneCall(await createClinic(app.t.db, { settings: { booking_days: 1 } }), ['1', '9'], { from: '+919845300002' });
    expect(full.words[1]).toMatch(/^Sorry, there are no free tokens/);
    clock = ist('2026-10-15 18:05');
    const limited = await createClinic(app.t.db, { settings: { max_bookings_per_phone_per_day: 1 } });
    await takeTokens(app.t.db, limited, limited.doctors['Dr. Ramesh Kumar'], THURSDAY, [3], '+919845300003');
    const limit = await phoneCall(limited, ['1', '1', ''], { from: '+919845300003' });
    expect(limit.words[2]).toMatch(/^This phone number already has the most bookings/);
    for (const call of [walk, full, limit]) {
      for (const url of call.said.slice(1)) {
        expect(url).toMatch(/^https:\/\/kartha\.test\/api\/voice\/[0-9a-f]{64}\.wav$/);
        expect(await voicesIn(url)).toEqual(new Set(['en-IN-Wavenet-A']));
      }
    }
    await app.settle();
  });

  it('escapes the clinic’s name in the SSML, and reads it as written', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Smith & Sons <Kids> "Care"' });
    const sent = app.tts.requests.length;
    const { words } = await phoneCall(clinic, ['1', '9']);
    expect(words[0]).toMatch(/^Welcome to Smith & Sons <Kids> "Care"\. For English, press 1\./);
    const welcome = app.tts.requests.slice(sent).find((r) => r.body.input.ssml?.includes('Welcome'));
    expect(welcome?.body.input.ssml).toBe('<speak>Welcome to Smith &amp; Sons &lt;Kids&gt; &quot;Care&quot;.</speak>');
    await app.settle();
  });

  it("falls back to Exotel's text-to-speech, with the same words, when Google can't make an English prompt; the booking goes on", async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Brookside Clinic', doctors: twoDoctors });
    const from = '+919845300010';
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(' '));
    try {
      // Google goes down while the caller hears the greeting.
      const call = await phoneCall(clinic, ['1', '1', '1', ''], { from, beforePress: async (_prompt, step) => void (step === 'menu' && app.tts.failAll()) });
      const said = call.events.filter((e) => e.type === 'say');
      expect(said[0].audioUrl).toMatch(/^https:\/\/kartha\.test\/api\/voice\//);
      expect(said.slice(1).every((e) => e.text && !e.audioUrl)).toBe(true);
      expect(call.words[1]).toBe("Please choose your doctor. For Doctor Ramesh Kumar, General physician, press 1. For Doctor Priya Rao, Children's doctor, press 2. To talk to the reception, press 9.");
      expect(call.words[2]).toMatch(/^For Doctor .+?, the next available token is number 18, today, Thursday 15 October, from 6:15 to 6:30 PM\./);
      expect(call.words[3]).toMatch(/^Your token with Doctor .+? is booked\. Token number 18/);
      await app.settle();
    } finally {
      app.tts.restore();
      console.warn = warn;
    }
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, status: 'booked', language: 'en' })]);
    expect(warnings.join('\n')).toMatch(/an English prompt could not be spoken \(http_503\); Exotel's text-to-speech reads it/);
    expect(warnings.join('\n')).not.toContain('9845300010');
  });
});

describe('a call in Kannada or Hindi', () => {
  const AUDIO_URL = /^https:\/\/kartha\.test\/api\/voice\/[0-9a-f]{64}\.wav$/;
  const spokenOnly = (events: CallEvent[]) => events.filter((e) => e.type === 'say').every((e) => e.audioUrl && !e.text);

  it('speaks the whole Kannada call: doctors, offer and read-back, with English names in the English voice', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Harbour Clinic', doctors: twoDoctors });
    const from = '+919845200001';
    const { said: heard, events, end } = await phoneCall(clinic, ['2', '2', '1', ''], { from });
    expect(spokenOnly(events)).toBe(true);
    expect(await listen(heard[1])).toEqual([
      'kn: ದಯವಿಟ್ಟು ನಿಮ್ಮ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಿ.',
      'en: Doctor Ramesh Kumar, General physician.',
      'kn: ಇವರಿಗಾಗಿ ಒಂದನ್ನು ಒತ್ತಿರಿ.',
      "en: Doctor Priya Rao, Children's doctor.",
      'kn: ಇವರಿಗಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.',
      'kn: ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.',
    ]);
    // The offer and the read-back name the doctor chosen first, in the English voice, as the doctor menu did.
    expect(await listen(heard[2])).toEqual([
      "en: Doctor Priya Rao, Children's doctor.",
      'kn: ಮುಂದಿನ ಲಭ್ಯವಿರುವ ಟೋಕನ್ ಸಂಖ್ಯೆ 18.',
      'kn: ಇಂದು, ಗುರುವಾರ, ಅಕ್ಟೋಬರ್ 15, ಸಂಜೆ 6 ಗಂಟೆ 15 ನಿಮಿಷದಿಂದ 6 ಗಂಟೆ 30 ನಿಮಿಷದವರೆಗೆ.',
      'kn: ಈ ಟೋಕನ್ ಬುಕ್ ಮಾಡಲು ಒಂದನ್ನು ಒತ್ತಿರಿ.',
      'kn: ಮುಂದಿನ ಟೋಕನ್‌ಗಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.',
      'kn: ಬೇರೆ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಮೂರನ್ನು ಒತ್ತಿರಿ.',
      'kn: ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.',
    ]);
    expect(await listen(heard[3])).toEqual([
      "en: Doctor Priya Rao, Children's doctor.",
      'kn: ನಿಮ್ಮ ಟೋಕನ್ ಬುಕ್ ಆಗಿದೆ.',
      'kn: ಟೋಕನ್ ಸಂಖ್ಯೆ 18.',
      'kn: ಇಂದು, ಗುರುವಾರ, ಅಕ್ಟೋಬರ್ 15, ಸಂಜೆ 6 ಗಂಟೆ 15 ನಿಮಿಷದಿಂದ 6 ಗಂಟೆ 30 ನಿಮಿಷದವರೆಗೆ.',
      'kn: ಈ ವಿವರಗಳನ್ನು ನಿಮ್ಮ ಫೋನ್‌ಗೆ ಎಸ್‌ಎಂಎಸ್ ಮೂಲಕ ಕಳುಹಿಸುತ್ತೇವೆ.',
      'kn: ಮತ್ತೊಮ್ಮೆ, ನಿಮ್ಮ ಟೋಕನ್ ಸಂಖ್ಯೆ 18.',
      'kn: ಕರೆ ಮಾಡಿದ್ದಕ್ಕಾಗಿ ಧನ್ಯವಾದಗಳು.',
    ]);
    expect(end).toEqual({ type: 'hangup', reason: 'flow_end' });
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Priya Rao', token: 18, phone: from, language: 'kn', status: 'booked' })]);
  });

  it('speaks the whole Hindi call, with tomorrow’s date and a morning time, and no message promised to a landline', async () => {
    clock = ist('2026-10-15 19:50'); // after the last token today: the first free one is tomorrow morning
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    const landline = '+911123450001';
    const { said: heard, events } = await phoneCall(clinic, ['3', '1', '1', ''], { from: landline });
    expect(spokenOnly(events)).toBe(true);
    expect(await listen(heard[1])).toEqual([
      'hi: कृपया अपने डॉक्टर चुनें।',
      'en: Doctor Ramesh Kumar, General physician.',
      'hi: इनके लिए एक दबाएँ।',
      "en: Doctor Priya Rao, Children's doctor.",
      'hi: इनके लिए दो दबाएँ।',
      'hi: रिसेप्शन से बात करने के लिए नौ दबाएँ।',
    ]);
    expect(await listen(heard[2])).toEqual([
      'en: Doctor Ramesh Kumar, General physician.',
      'hi: अगला उपलब्ध टोकन नंबर 1 है।',
      'hi: कल, शुक्रवार, 16 अक्टूबर, सुबह 10 बजे से 10 बजकर 15 मिनट तक।',
      'hi: यह टोकन बुक करने के लिए एक दबाएँ।',
      'hi: अगले टोकन के लिए दो दबाएँ।',
      'hi: दूसरा डॉक्टर चुनने के लिए तीन दबाएँ।',
      'hi: रिसेप्शन से बात करने के लिए नौ दबाएँ।',
    ]);
    expect(await listen(heard[3])).toEqual([
      'en: Doctor Ramesh Kumar, General physician.',
      'hi: आपका टोकन बुक हो गया है।',
      'hi: टोकन नंबर 1।',
      'hi: कल, शुक्रवार, 16 अक्टूबर, सुबह 10 बजे से 10 बजकर 15 मिनट तक।',
      'hi: फिर से, आपका टोकन नंबर 1 है।',
      'hi: कॉल करने के लिए धन्यवाद।',
    ]);
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ doctor: 'Dr. Ramesh Kumar', token: 1, appt_date: '2026-10-16', language: 'hi' })]);
  });

  it('says "no more tokens", "no free tokens" and the per-number limit in the caller’s language', async () => {
    clock = ist('2026-10-15 19:20');
    const clinic = await createClinic(app.t.db, { settings: { booking_days: 1, max_bookings_per_phone_per_day: 1 } });
    // Tokens 23 and 24 are left today; 2 twice runs out.
    const walk = await phoneCall(clinic, ['2', '2', '2', '9'], { from: '+919845200002' });
    expect((await listen(walk.said[3])).slice(0, 2)).toEqual(['kn: ಅದರ ನಂತರ ಬೇರೆ ಯಾವುದೇ ಟೋಕನ್ ಲಭ್ಯವಿಲ್ಲ.', 'kn: ಮೊದಲ ಲಭ್ಯ ಟೋಕನ್ ಅನ್ನು ಮತ್ತೆ ಕೇಳಲು ಒಂದನ್ನು ಒತ್ತಿರಿ.']);
    expect(walk.end).toEqual({ type: 'connect', to: ['+919800000099'] });

    // One booking a day for this number: the second attempt hears why, in Hindi, and is put through.
    const limited = '+919845200003';
    await phoneCall(clinic, ['3', '1', ''], { from: limited });
    const again = await phoneCall(clinic, ['3', '1', ''], { from: limited });
    expect(await listen(again.said[2])).toEqual(['hi: इस फ़ोन नंबर पर उस दिन की अधिकतम बुकिंग पहले ही हो चुकी हैं।', 'hi: कृपया लाइन पर बने रहें, हम आपको रिसेप्शन से जोड़ रहे हैं।']);
    expect(again.end).toEqual({ type: 'connect', to: ['+919800000099'] });

    // Token 24 is booked too: nothing is left today.
    await phoneCall(clinic, ['1', '1', ''], { from: '+919845200004' });
    const full = await phoneCall(clinic, ['2', '9'], { from: '+919845200005' });
    expect(await listen(full.said[1])).toEqual([
      'en: Doctor Ramesh Kumar, General physician.',
      'kn: ಕ್ಷಮಿಸಿ, ಈ ವೈದ್ಯರ ಬಳಿ ಈಗ ಯಾವುದೇ ಟೋಕನ್ ಲಭ್ಯವಿಲ್ಲ.',
      'kn: ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.',
    ]);
    expect(full.end).toEqual({ type: 'connect', to: ['+919800000099'] });
  });

  it('says sorry before a Kannada or Hindi menu heard again after a wrong key or none, and in its own repeats', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    // The language step gets each language's "sorry" sentences ready, after answering.
    const start = app.tts.requests.length;
    await phoneCall(clinic, ['2', '9'], { from: '+919845200051' });
    await phoneCall(clinic, ['3', '9'], { from: '+919845200052' });
    await app.settle();
    const sorry = (sentence: string) => /^(kn|hi)-IN-[^:]+: (ಕ್ಷಮಿಸಿ, (ನೀವು|ನಿಮ್ಮ ಆಯ್ಕೆ)|माफ़ कीजिए, (आपने|हमें))/.test(sentence);
    expect(app.tts.sentences.slice(start).filter(sorry)).toHaveLength(4); // two per language, made once
    const prepared = app.tts.requests.length;

    // Kannada: 7 at the doctor menu (not on it), then nothing three times; 1 pressed during the message that follows.
    const kn = await phoneCall(clinic, ['2', '7', '', '', '', '1'], { from: '+919845200053' });
    const WRONG = 'kn: ಕ್ಷಮಿಸಿ, ನೀವು ಒತ್ತಿದ ಸಂಖ್ಯೆ ಸರಿಯಿಲ್ಲ.';
    const NOTHING = 'kn: ಕ್ಷಮಿಸಿ, ನಿಮ್ಮ ಆಯ್ಕೆ ನಮಗೆ ಸಿಗಲಿಲ್ಲ.';
    const MENU = 'kn: ದಯವಿಟ್ಟು ನಿಮ್ಮ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಿ.';
    const OFFER = 'kn: ಮುಂದಿನ ಲಭ್ಯವಿರುವ ಟೋಕನ್ ಸಂಖ್ಯೆ 18.';
    const RAMESH = 'en: Doctor Ramesh Kumar, General physician.';
    const opening = async (i: number, sentences = 2) => (await listen(kn.said[i])).slice(0, sentences);
    expect(await opening(1)).toEqual([MENU, 'en: Doctor Ramesh Kumar, General physician.']); // the first time: no sorry
    expect(await opening(2)).toEqual([WRONG, MENU]); // after 7
    expect(await opening(3)).toEqual([NOTHING, MENU]); // the menu's own repeats, while nothing is pressed
    expect(kn.said[4]).toBe(kn.said[3]);
    // After the menu ended with no key: the reception, not the menu again, and the 1 pressed then chose nobody.
    expect(await listen(kn.said[5])).toEqual([NOTHING, ...receptionHoldPrompt('kn').parts.map((part) => `kn: ${part}`)]);
    expect(kn.said).toHaveLength(6);
    expect(kn.end).toEqual({ type: 'connect', to: ['+919800000099'] });
    // Doctor 1, then 5 at the offer (not on it): the same token again, saying sorry first.
    const knOffer = await phoneCall(clinic, ['2', '1', '5', '9'], { from: '+919845200058' });
    expect((await listen(knOffer.said[2])).slice(0, 3)).toEqual([RAMESH, OFFER, 'kn: ಇಂದು, ಗುರುವಾರ, ಅಕ್ಟೋಬರ್ 15, ಸಂಜೆ 6 ಗಂಟೆ 15 ನಿಮಿಷದಿಂದ 6 ಗಂಟೆ 30 ನಿಮಿಷದವರೆಗೆ.']);
    expect((await listen(knOffer.said[3])).slice(0, 3)).toEqual([WRONG, RAMESH, OFFER]); // after 5: the same token again
    expect(knOffer.end).toEqual({ type: 'connect', to: ['+919800000099'] });
    // No "sorry" sentence went to Google again: the repeats were joined from kept sentences.
    expect(app.tts.sentences.slice(prepared).filter(sorry)).toEqual([]);

    // Hindi: nothing pressed at the offer.
    const hi = await phoneCall(clinic, ['3', '1', '', '', '', '9'], { from: '+919845200054' });
    expect((await listen(hi.said[2])).slice(0, 2)).toEqual([RAMESH, 'hi: अगला उपलब्ध टोकन नंबर 18 है।']);
    expect((await listen(hi.said[3])).slice(0, 3)).toEqual(['hi: माफ़ कीजिए, हमें आपका जवाब नहीं मिला।', RAMESH, 'hi: अगला उपलब्ध टोकन नंबर 18 है।']);
    // After the offer ended with no key: the reception, not the offer again (9 pressed during the message).
    expect(await listen(hi.said[5])).toEqual(['hi: माफ़ कीजिए, हमें आपका जवाब नहीं मिला।', ...receptionHoldPrompt('hi').parts.map((part) => `hi: ${part}`)]);
    expect(hi.said).toHaveLength(6);
    expect(hi.end).toEqual({ type: 'connect', to: ['+919800000099'] });
    // A key that isn't on "no free tokens" (only 9 is) is a wrong key too: nothing is left today at 19:50.
    clock = ist('2026-10-15 19:50');
    const full = await phoneCall(await createClinic(app.t.db, { settings: { booking_days: 1 } }), ['3', '3', '9'], { from: '+919845200055' });
    expect(await listen(full.said[2])).toEqual([
      'hi: माफ़ कीजिए, आपने जो नंबर दबाया वह सही नहीं है।',
      RAMESH,
      'hi: माफ़ कीजिए, इस डॉक्टर के पास अभी कोई टोकन उपलब्ध नहीं है।',
      'hi: रिसेप्शन से बात करने के लिए नौ दबाएँ।',
    ]);
    expect(full.end).toEqual({ type: 'connect', to: ['+919800000099'] });
    clock = ist('2026-10-15 18:05');

    // English the same way, in Google's English voice: "sorry" after a wrong key, and in the menu's own repeats.
    const en = await phoneCall(clinic, ['1', '7', '1', '5', '9'], { from: '+919845200056' });
    expect(en.words[2]).toBe(`Sorry, that key is not on the menu. ${en.words[1]}`);
    expect(en.words[4]).toBe(`Sorry, that key is not on the menu. ${en.words[3]}`);
    expect(en.words[3]).toMatch(/^For Doctor .+?, the next available token is number 18/);
    const call = { callSid: newCallSid(), from: '+919845200057', to: clinic.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '1');
    await app.settle(); // the language step's English "sorry" sentences
    const doctors = await (await request(app.handler, call, 'doctors')).json();
    expect((await listen(doctors.repeat_gather_prompt.audio_url)).slice(0, 2)).toEqual(["en: Sorry, we didn't get your choice.", 'en: Please choose your doctor.']);
  });

  it('reads a name written in Kannada letters with the Kannada voice, exactly as the clinic wrote it', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, {
      doctors: [
        { name: 'ಡಾ. ಅನನ್ಯ ರಾವ್', specialty: 'ಸಾಮಾನ್ಯ ವೈದ್ಯರು', key: 1 },
        { name: 'Dr. Rahul Mehta', specialty: 'Pediatrics', key: 2 },
      ],
    });
    const { said: heard } = await phoneCall(clinic, ['2', '9']);
    expect((await listen(heard[1])).slice(1, 4)).toEqual(['kn: ಡಾ. ಅನನ್ಯ ರಾವ್, ಸಾಮಾನ್ಯ ವೈದ್ಯರು.', 'kn: ಇವರಿಗಾಗಿ ಒಂದನ್ನು ಒತ್ತಿರಿ.', 'en: Doctor Rahul Mehta, Pediatrics.']);
  });

  it('makes each sentence once, and gives Exotel an audio URL with no secret or phone number in it', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    const first = await phoneCall(clinic, ['2', '1', '1', ''], { from: '+919845200011' });
    await app.settle(); // the language step's background work: the apology, made ahead
    const sent = app.tts.requests.length;
    const second = await phoneCall(clinic, ['2', '1', '1', ''], { from: '+919845200012' });
    // Only what is new for token 19 went to Google: the greeting, doctor menu and fixed sentences were kept.
    expect(app.tts.sentences.slice(sent)).toEqual([
      'kn-IN-Chirp3-HD-Kore: ಮುಂದಿನ ಲಭ್ಯವಿರುವ ಟೋಕನ್ ಸಂಖ್ಯೆ 19.',
      'kn-IN-Chirp3-HD-Kore: ಇಂದು, ಗುರುವಾರ, ಅಕ್ಟೋಬರ್ 15, ಸಂಜೆ 6 ಗಂಟೆ 30 ನಿಮಿಷದಿಂದ 6 ಗಂಟೆ 45 ನಿಮಿಷದವರೆಗೆ.',
      'kn-IN-Chirp3-HD-Kore: ಟೋಕನ್ ಸಂಖ್ಯೆ 19.',
      'kn-IN-Chirp3-HD-Kore: ಮತ್ತೊಮ್ಮೆ, ನಿಮ್ಮ ಟೋಕನ್ ಸಂಖ್ಯೆ 19.',
    ]);
    expect(second.said.slice(0, 2)).toEqual(first.said.slice(0, 2));

    // The request to Google: the key in a header (never the URL), LINEAR16 at 8 kHz, the Kannada voice.
    const last = app.tts.requests.at(-1)!;
    expect(last.url).toBe('https://texttospeech.googleapis.com/v1/text:synthesize');
    expect(last.headers.get('x-goog-api-key')).toBe('tts-test');
    expect(last.body).toEqual({
      input: { text: 'ಮತ್ತೊಮ್ಮೆ, ನಿಮ್ಮ ಟೋಕನ್ ಸಂಖ್ಯೆ 19.' },
      voice: { languageCode: 'kn-IN', name: 'kn-IN-Chirp3-HD-Kore' },
      audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 8000 },
    });

    for (const url of [...first.said, ...second.said]) {
      expect(url).toMatch(AUDIO_URL);
      for (const secret of [EXOTEL_SECRET, 'tts-test', '9845200011', '9845200012', clinic.publicKey]) expect(url).not.toContain(secret);
      const path = new URL(url).pathname;
      // What Exotel fetches: an 8 kHz, 16-bit, mono WAV file, the same for HEAD, cacheable (a key's audio never changes).
      const res = await app.handler(new Request(`${ORIGIN}${path}`));
      const wav = new Uint8Array(await res.arrayBuffer());
      const header = new DataView(wav.buffer);
      expect([String.fromCharCode(...wav.slice(0, 4)), header.getUint16(22, true), header.getUint32(24, true), header.getUint16(34, true)]).toEqual(['RIFF', 1, 8000, 16]);
      expect(res.headers.get('cache-control')).toBe('public, max-age=604800, immutable');
      const head = await app.handler(new Request(`${ORIGIN}${path}`, { method: 'HEAD' }));
      expect([head.status, head.headers.get('content-type'), head.headers.get('content-length'), await head.text()]).toEqual([200, 'audio/wav', String(wav.length), '']);
    }
    for (const path of ['/api/voice/' + '0'.repeat(64) + '.wav', '/api/voice/not-a-key.wav', `/api/voice/${new URL(first.said[1]).pathname.slice(11, 75)}.mp3`]) {
      expect((await app.handler(new Request(`${ORIGIN}${path}`))).status, path).toBe(404);
    }
  });

  it('when Google fails, apologises in the caller’s language and puts them through to the reception, booking nothing unheard', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    await phoneCall(clinic, ['2', '9'], { from: '+919845200021' }); // the greeting and the doctor menu are made
    await app.settle(); // and the Kannada apology
    const before = (await appointments(clinic)).length;
    app.tts.failAll();
    try {
      // The doctor menu is kept, but token 18's offer is new and can't be made. The caller presses 1
      // during the apology: no token is booked, and the next step puts them through.
      const { said: heard, events, end } = await phoneCall(clinic, ['2', '1', '1'], { from: '+919845200022' });
      expect(spokenOnly(events)).toBe(true);
      expect(await listen(heard[2])).toEqual(['kn: ಕ್ಷಮಿಸಿ, ತಾಂತ್ರಿಕ ತೊಂದರೆಯಿಂದ ಈಗ ಮುಂದುವರಿಸಲು ಸಾಧ್ಯವಾಗುತ್ತಿಲ್ಲ.', 'kn: ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿರಿ, ನಿಮ್ಮನ್ನು ರಿಸೆಪ್ಷನ್‌ಗೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇವೆ.']);
      expect(end).toEqual({ type: 'connect', to: ['+919800000099'] });
      expect(await appointments(clinic)).toHaveLength(before);
    } finally {
      app.tts.restore();
    }
  });

  it('says plainly in English when not even the apology is ready, and still puts the caller through', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { name: 'Brand New Clinic', doctors: twoDoctors });
    await request(app.handler, { callSid: newCallSid(), from: CALLER, to: clinic.exophone }, 'menu'); // the greeting is made
    app.tts.failAll();
    try {
      const { said: heard, end } = await phoneCall(clinic, ['3', '']);
      expect(heard[1]).toBe("Sorry, we can't speak Hindi on this call right now. Please hold while we connect you to the reception.");
      expect(end).toEqual({ type: 'connect', to: ['+919800000099'] });
    } finally {
      app.tts.restore();
      await app.settle(); // the apology the language step tried to make while Google was down
    }
  });

  it('gives up on a slow voice in time for Exotel (3 seconds) and apologises', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db, { doctors: twoDoctors });
    const call = { callSid: newCallSid(), from: '+919845200031', to: clinic.exophone };
    await request(app.handler, call, 'menu');
    await request(app.handler, call, 'language', '2');
    await app.settle();
    app.tts.hangNext();
    const started = Date.now();
    const answer = await (await request(app.handler, call, 'doctors')).json();
    expect(Date.now() - started).toBeLessThan(4500);
    expect(await listen(answer.gather_prompt.audio_url)).toEqual(['kn: ಕ್ಷಮಿಸಿ, ತಾಂತ್ರಿಕ ತೊಂದರೆಯಿಂದ ಈಗ ಮುಂದುವರಿಸಲು ಸಾಧ್ಯವಾಗುತ್ತಿಲ್ಲ.', 'kn: ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿರಿ, ನಿಮ್ಮನ್ನು ರಿಸೆಪ್ಷನ್‌ಗೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇವೆ.']);
    expect([answer.input_timeout, answer.repeat_menu]).toEqual([1, 0]);
    expect((await request(app.handler, call, 'doctor', '')).status).toBe(302);
    expect((await request(app.handler, call, 'reception')).status).toBe(200); // → Connect
  }, 15_000);

  it('still reads a booking back when its Kannada can’t be made: in English, saying why first', async () => {
    clock = ist('2026-10-15 18:05');
    const clinic = await createClinic(app.t.db);
    const { said: heard } = await phoneCall(clinic, ['2', '1', ''], {
      from: '+919845200041',
      beforePress: async (_prompt, step) => {
        if (step === 'offer') app.tts.failAll(); // Google goes down while the caller listens to the offer
      },
    });
    app.tts.restore();
    expect(heard[2]).toBe(
      "Sorry, we can't speak Kannada on this call right now. Your token with Doctor Ramesh Kumar, General physician, is booked. Token number 18, today, Thursday 15 October, from 6:15 to 6:30 PM. We will send these details to your phone by SMS. Once again, your token number is 18. Thank you for calling.",
    );
    expect(await appointments(clinic)).toEqual([expect.objectContaining({ token: 18, language: 'kn' })]);
  });
});
