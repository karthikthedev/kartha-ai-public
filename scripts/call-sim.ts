/**
 * Phone call simulator: try the keypad booking menu on your computer, without Exotel, a phone number
 * or any account. It starts a throwaway in-memory database, sets up a clinic, and plays calls through
 * the same three call flows you build in Exotel (src/server/booking/call-flow.ts), against the real
 * API code. You read what the caller would hear and press keys.
 *
 *   npm run call:sim                                  the example clinic (scripts/clinic-setup.example.json)
 *   npm run call:sim -- --file my-clinic.json         your own clinic setup file
 *   npm run call:sim -- --at "2026-10-15 18:05"       pretend it's this time in India
 *   npm run call:sim -- --from 9845012345             the caller's number
 *   npm run call:sim -- --keys "1,1"                  press these keys instead of asking (then hang up)
 *   npm run call:sim -- --name "Harbour Clinic"       the clinic name the greeting says
 *   npm run call:sim -- --voice google                speak every prompt with Google's real voices
 *                                                     (GOOGLE_TTS_API_KEY from the shell or .env; paid,
 *                                                     a few rupees at most) and save each prompt as a
 *                                                     WAV file in --audio-dir (default voice-samples/)
 *
 * What happens when a step fails depends on how Exotel's flows are set up (call-flow.ts, FlowSetup):
 *
 *   --flows live                  the live PROD flows as last seen on the dashboard (10 Dec 2026): the default
 *   --flows option-a              runbook step 3 (docs/ARCHITECTURE.md, section 8)
 *   --flows recommended           runbook steps 3 and 4, and a message when the reception can't be reached
 *   --flows design                the API's design without Exotel's retries, as most tests use it
 *   --fail "offer:500"            make steps fail: step:how[:times], several separated by commas. how is an
 *                                 HTTP status other than 200 (the step doesn't run), timeout (no answer within
 *                                 5 seconds; the step doesn't run), late (the step runs and saves its work, but
 *                                 answers too late), lost (the step runs and saves its work, and Exotel gets 502
 *                                 instead of its answer) or invalid (a 200 Exotel can't use: Gathers and connect
 *                                 only). times: a number (1 if left out) or all. Each failure applies to that
 *                                 step's next requests, across calls.
 *   --reception not_answered      what the reception does when the Connect dials it: answered (the default),
 *                                 not_answered or caller_hung_up
 *   --assume-passthru-no-answer   UNVERIFIED: a Passthru that never answers takes its second branch. Without it
 *                                 the call stops there, because Exotel doesn't document what it does then.
 *
 * It shows Kartha's code against a model of Exotel's flows: never take it as proof of how a live call
 * behaves (docs/ARCHITECTURE.md).
 *
 * Nothing is sent: the SMS confirmation is printed, marked "not sent", once the call has ended (as in
 * production, the simulated Exotel reports a call over only after its hang-up). Every prompt (English,
 * Kannada and Hindi) is spoken by a stand-in for Google unless --voice google is given; either way each
 * audio prompt is printed sentence by sentence, with its voice (and the English voice's speed and pitch). Nothing is kept: the database disappears when the
 * simulator stops.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createApp } from '../src/server/app.ts';
import { exotelQuery, FLOW_SETUP_NAMES, FLOW_SETUPS, runCall, type CallEvent, type FlowSetupName, type ReceptionOutcome, type UrlFailure } from '../src/server/booking/call-flow.ts';
import { EXOTEL_STEPS, type ExotelStep } from '../src/server/booking/exotel.ts';
import { slotLabel } from '../src/server/booking/format.ts';
import { applyClinicSetup, clinicSetupSchema, describeDoctor, setupProblems } from '../src/server/booking/setup.ts';
import { localDate } from '../src/server/booking/slots.ts';
import {
  DEFAULT_BOOKING_SMS_MESSAGE,
  DEFAULT_ENGLISH_SPEECH,
  DEFAULT_GOOGLE_TTS_NAME_VOICE,
  DEFAULT_GOOGLE_TTS_VOICES,
  loadBookingConfig,
  taggedBookingTemplate,
  type AppConfig,
  type VoiceConfig,
} from '../src/server/config.ts';
import { createDatabase, one } from '../src/server/db/client.ts';
import { migrate } from '../src/server/db/migrate.ts';
import { exotelTime } from '../src/server/notify/calls.ts';
import { createNotifier } from '../src/server/notify/index.ts';
import { normalisePhone } from '../src/server/phone.ts';
import { randomToken } from '../src/server/security.ts';
import { createGoogleSpeech, type Synthesizer } from '../src/server/speech/google.ts';
import { readWav, writeWav } from '../src/server/speech/wav.ts';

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
const text = (name: string) => (typeof options[name] === 'string' ? (options[name] as string) : undefined);

// ---------- The clinic ----------

const file = text('file') ?? new URL('./clinic-setup.example.json', import.meta.url);
let raw: unknown;
try {
  raw = JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
  fail(`Could not read ${file}: ${error instanceof Error ? error.message : error}`);
}
const parsed = clinicSetupSchema.safeParse(raw);
if (!parsed.success) fail(`The clinic setup has problems:\n  - ${setupProblems(parsed.error).join('\n  - ')}`);
const setup = { ...parsed.data, bookingEnabled: true };

const TZ = 'Asia/Kolkata';
const at = text('at');
const start = at ? new Date(`${at.trim().replace(' ', 'T')}:00+05:30`) : new Date();
if (Number.isNaN(start.getTime())) fail('--at must look like "2026-10-15 18:05" (India time).');
const startedAt = Date.now();
const now = () => new Date(start.getTime() + (Date.now() - startedAt));

let caller = normalisePhone(text('from') ?? '+919845012345') ?? fail('--from must be a phone number, e.g. 9845012345.');
const scripted = text('keys')?.split(',').map((k) => k.trim());

// ---------- How the flows handle failures, and the failures to act out ----------

const flowsName = text('flows') ?? 'live';
if (!(FLOW_SETUP_NAMES as readonly string[]).includes(flowsName)) fail(`--flows must be one of: ${FLOW_SETUP_NAMES.join(', ')}.`);
const flows = FLOW_SETUPS[flowsName as FlowSetupName];
const RECEPTION_OUTCOMES: readonly ReceptionOutcome[] = ['answered', 'not_answered', 'caller_hung_up'];
const reception = (text('reception') ?? 'answered') as ReceptionOutcome;
if (!RECEPTION_OUTCOMES.includes(reception)) fail(`--reception must be one of: ${RECEPTION_OUTCOMES.join(', ')}.`);
const assumePassthruNoAnswer = options['assume-passthru-no-answer'] === true;

const GATHER_STEPS: readonly ExotelStep[] = ['menu', 'doctors', 'offer', 'booked'];
type SimulatedFailure = { step: ExotelStep; how: number | 'timeout' | 'late' | 'lost' | 'invalid'; left: number };
const failures: SimulatedFailure[] = (text('fail') ?? '')
  .split(',')
  .map((spec) => spec.trim())
  .filter(Boolean)
  .map((spec) => {
    const [step = '', how = '', times] = spec.split(':').map((part) => part.trim());
    if (!(EXOTEL_STEPS as readonly string[]).includes(step)) fail(`--fail: "${step}" is not a step (${EXOTEL_STEPS.join(', ')}).`);
    const status = /^[1-5]\d\d$/.test(how) && how !== '200' ? Number(how) : null;
    if (status === null && !['timeout', 'late', 'lost', 'invalid'].includes(how)) fail(`--fail: "${how}" must be an HTTP status other than 200, timeout, late, lost or invalid.`);
    if (how === 'invalid' && step !== 'connect' && !GATHER_STEPS.includes(step as ExotelStep)) fail('--fail: invalid applies to the Gathers (menu, doctors, offer, booked) and connect only.');
    const left = times === undefined ? 1 : times === 'all' ? Infinity : /^[1-9]\d*$/.test(times) ? Number(times) : fail(`--fail: "${times}" must be a number or all.`);
    return { step: step as ExotelStep, how: status ?? (how as SimulatedFailure['how']), left };
  });

/** A request that didn't answer in time, as the call runner takes a rejected request. */
class SimulatedNoAnswer extends Error {
  step: ExotelStep;
  constructor(step: ExotelStep) {
    super(`the ${step} step didn't answer in time (simulated)`);
    this.step = step;
  }
}

// ---------- A throwaway database and the real API ----------

const pglite = await PGlite.create();
const server = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0, maxConnections: 2 });
await server.start();
const db = createDatabase(`postgres://postgres:postgres@${server.getServerConn()}/postgres`, { maxConnections: 1 });
await migrate(db);

const businessId = one(
  await db.query<{ id: string }>(`INSERT INTO businesses (name, category, city, public_key) VALUES ($1, 'clinic', 'Bengaluru', $2) RETURNING id`, [
    text('name') ?? 'Harbour Clinic',
    randomToken(18),
  ]),
).id;
await db.transaction((tx) => applyClinicSetup(tx, businessId, setup, localDate(now(), TZ), now()));

/** What would have gone to Exotel, printed instead. */
const outbox: string[] = [];
/** Calls that have ended, with their EndTime: the simulated Call Details reports these over, any other call live. */
const endedCalls = new Map<string, string>();
const simulatedNetwork: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const callSid = /\/Calls\/([^/?]+)\.json$/.exec(url)?.[1];
  if (url.includes('exotel.com') && callSid) {
    const sid = decodeURIComponent(callSid);
    const endTime = endedCalls.get(sid) ?? null;
    return Response.json({ Call: { Sid: sid, Status: endTime ? 'completed' : 'in-progress', EndTime: endTime, Direction: 'inbound' } });
  }
  if (url.includes('exotel.com')) {
    const form = new URLSearchParams(String(init?.body));
    outbox.push(`📩 SMS to ${form.get('To')} (not sent, simulator), after the call ended:\n     "${form.get('Body')}"`);
    return Response.json({ SMSMessage: { Sid: `sim_${randomToken(6)}`, Status: 'queued' } });
  }
  throw new Error(`The simulator doesn't reach ${url}`);
};

// ---------- Voices for English, Kannada and Hindi ----------

const voiceMode = text('voice') ?? 'stand-in';
if (voiceMode !== 'stand-in' && voiceMode !== 'google') fail('--voice must be google (or leave it out for the stand-in voices).');
const audioDir = text('audio-dir') ?? 'voice-samples';
let google: Synthesizer | null = null;
let voiceSettings: Pick<VoiceConfig, 'voices' | 'nameVoice' | 'english'> = { voices: DEFAULT_GOOGLE_TTS_VOICES, nameVoice: DEFAULT_GOOGLE_TTS_NAME_VOICE, english: { ...DEFAULT_ENGLISH_SPEECH } };
if (voiceMode === 'google') {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const problems: string[] = [];
  // Only the key and the voice settings are read; the audio is served by the simulator itself.
  const booking = loadBookingConfig((name) => (name === 'APP_URL' ? 'http://localhost' : process.env[name]?.trim() || undefined), problems);
  if (problems.length) fail(problems.join(' '));
  if (!booking.voice) fail('--voice google needs GOOGLE_TTS_API_KEY, in the shell or in .env.');
  google = createGoogleSpeech(booking.voice);
  voiceSettings = booking.voice;
}
/** Every sentence spoken so far, by its samples, so a joined prompt can be printed sentence by sentence. */
const sentences: { samples: Uint8Array; label: string }[] = [];
const speech: Synthesizer = {
  async synthesize(sentence, voice, signal, style) {
    const started = Date.now();
    // The stand-in "speaks" the words as the samples themselves: enough to print them back.
    const words = new TextEncoder().encode(`${voice}|${sentence}`);
    const audio = google ? await google.synthesize(sentence, voice, signal, style) : writeWav(new Uint8Array([...words, ...(words.length % 2 ? [0] : [])]));
    const how = style ? ` [rate ${style.speakingRate}, pitch ${style.pitch}]` : '';
    sentences.push({ samples: readWav(audio), label: `${voice}${how}: ${sentence}${google ? `   (${Date.now() - started} ms)` : ''}` });
    return audio;
  },
};
/** The sentences in a prompt's audio, in order, found by their samples. */
function sentencesIn(wav: Uint8Array): string[] {
  const samples = readWav(wav);
  const found: string[] = [];
  for (let at = 0; at < samples.length; ) {
    const hit = sentences.find((s) => s.samples.length <= samples.length - at && s.samples.every((byte, i) => samples[at + i] === byte));
    if (hit) found.push(hit.label);
    at += hit ? hit.samples.length : 2; // the silence between sentences
  }
  return found;
}

const SECRET = randomToken(32);
/** The booking SMS the simulator prints: EXOTEL_BOOKING_SMS_MESSAGE from the shell, or the built-in five-variable text. */
const smsMessage = process.env.EXOTEL_BOOKING_SMS_MESSAGE ?? DEFAULT_BOOKING_SMS_MESSAGE;
const exotel ={ accountSid: 'simulator', apiKey: 'simulator', apiToken: 'simulator', subdomain: 'api.exotel.com' as const, from: 'KARTHA', dltEntityId: 'simulator' };
const config: AppConfig = {
  databaseUrl: 'postgres://simulator',
  databasePoolMax: 1,
  hashSecret: randomToken(32),
  ownerSignupCode: null,
  ai: { mode: 'not_configured', provider: 'anthropic', apiKey: null, model: 'claude-opus-5-5', effort: 'low', baseUrl: null, missing: 'ANTHROPIC_API_KEY' },
  chatDailyLimitPerBusiness: 1,
  notify: {
    email: null,
    sms: null,
    bookingSms: {
      provider: 'exotel',
      ...exotel,
      dltTemplateId: 'simulator',
      statusCallbackBase: null,
      template: taggedBookingTemplate(smsMessage),
      message: smsMessage,
      category: 'service_implicit',
      smsType: 'transactional',
      callStatus: 'exotel',
    },
    bookingSmsEnabled: true,
    bookingSmsConfigured: true,
    missing: { email: [], sms: [], bookingSms: [] },
    problems: { bookingSms: [] },
    smsDailyLimit: 1,
  },
  booking: { exotelWebhookSecret: SECRET, voice: { provider: 'google', apiKey: 'simulator', ...voiceSettings, publicUrl: 'http://simulator.local' }, voiceMissing: [] },
};
const deferred: (() => Promise<void>)[] = [];
// The confirmation's watches wait between their questions to Exotel; the simulator doesn't make you wait.
const handler = createApp({ db, config, anthropic: null, notify: createNotifier(config.notify, simulatedNetwork), speech, now, defer: (task) => void deferred.push(task), sleep: async () => {} });

/** What each audio URL says, read when the step answers (the way Exotel fetches it), and saved with --voice google. */
const heard = new Map<string, { lines: string[]; file?: string }>();
async function exotelRequest(step: string, call: { callSid: string; from: string; to: string }, digits: string | null): Promise<Response> {
  const res = await handler(new Request(`http://simulator.local/api/exotel/${SECRET}/${step}?${exotelQuery(call, digits)}`));
  const answer = res.ok && res.headers.get('content-type') === 'application/json' ? await res.clone().json() : null;
  for (const url of [answer?.gather_prompt?.audio_url, answer?.repeat_gather_prompt?.audio_url]) {
    if (typeof url !== 'string' || heard.has(url)) continue;
    const audio = new Uint8Array(await (await handler(new Request(`http://simulator.local${new URL(url).pathname}`))).arrayBuffer());
    let file: string | undefined;
    if (google) {
      mkdirSync(audioDir, { recursive: true });
      file = join(audioDir, `${String(heard.size + 1).padStart(2, '0')}-${step}.wav`);
      writeFileSync(file, audio);
    }
    heard.set(url, { lines: sentencesIn(audio), file });
  }
  return res;
}

/** The API behind the failures asked for (--fail), each used up on its step's next requests. */
async function simulatedExotelRequest(step: ExotelStep, call: { callSid: string; from: string; to: string }, digits: string | null): Promise<Response> {
  const failure = failures.find((f) => f.step === step && f.left > 0);
  if (!failure) return exotelRequest(step, call, digits);
  failure.left--;
  const how = failure.how;
  if (typeof how === 'number') {
    console.log(`\n💥 Simulated: the ${step} step answers ${how} without doing its work.`);
    return new Response(null, { status: how });
  }
  if (how === 'timeout') {
    console.log(`\n💥 Simulated: the ${step} step doesn't answer within 5 seconds, and does none of its work.`);
    throw new SimulatedNoAnswer(step);
  }
  if (how === 'invalid') {
    console.log(`\n💥 Simulated: the ${step} step answers 200 with something Exotel can't use.`);
    return new Response('not json', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  await exotelRequest(step, call, digits);
  if (how === 'late') {
    console.log(`\n💥 Simulated: the ${step} step did its work, but its answer comes too late for Exotel.`);
    throw new SimulatedNoAnswer(step);
  }
  console.log(`\n💥 Simulated: the ${step} step did its work, but its answer is lost: Exotel gets 502.`);
  return new Response(null, { status: 502 });
}

// ---------- Calls ----------

/** Typed lines, queued so none are lost when they arrive before the question (pasted or piped input). */
const lines: string[] = [];
const waiting: ((line: string | null) => void)[] = [];
let inputClosed = false;
const rl = scripted ? null : createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
rl?.on('line', (line) => (waiting.length ? waiting.shift()!(line) : lines.push(line)));
rl?.on('close', () => {
  inputClosed = true;
  for (const resolve of waiting.splice(0)) resolve(null);
});
/** The next line typed, or null once input has ended. */
function ask(question: string): Promise<string | null> {
  process.stdout.write(question);
  if (lines.length) {
    const line = lines.shift()!;
    if (!process.stdin.isTTY) process.stdout.write(`${line}\n`);
    return Promise.resolve(line);
  }
  if (inputClosed) return Promise.resolve(null);
  return new Promise((resolve) =>
    waiting.push((line) => {
      if (line !== null && !process.stdin.isTTY) process.stdout.write(`${line}\n`);
      resolve(line);
    }),
  );
}
const failure = (status: UrlFailure) => (status === 'no_answer' ? 'no answer within 5 seconds' : status === 'invalid' ? "an answer Exotel can't use" : `it answered ${status}`);
const endings: Record<Extract<CallEvent, { type: 'hangup' }>['reason'], string> = {
  flow_end: '',
  caller: ' (caller hung up)',
  too_long: ' (too many steps)',
  no_reception: ' (the Connect dialled no one)',
  not_answered: ' (nobody at the reception answered)',
  gather_failed: ' (the flow hangs up after a failed step)',
};
const show = (event: CallEvent) => {
  if (event.type === 'say' && event.text) console.log(`\n🔊 ${event.text}`);
  else if (event.type === 'say') {
    const audio = heard.get(event.audioUrl ?? '');
    console.log(`\n🔊 (audio${audio?.file ? `, saved as ${audio.file}` : ''})`);
    for (const line of audio?.lines ?? [event.audioUrl]) console.log(`     ${line}`);
  }
  else if (event.type === 'press') console.log(`   ⌨  pressed ${event.key}`);
  else if (event.type === 'connect') console.log(`\n☎  The Connect dials the reception: ${event.to.join(', ')}${reception === 'answered' ? ' (someone answers)' : ''}`);
  else if (event.type === 'fallback') console.log(`\n⚠  The ${event.step} step failed (${failure(event.status)}); Exotel asks its Fallback URL, the same URL, once more.`);
  else if (event.type === 'failed') {
    const branch = flows.gatherFails === 'hangup' ? 'Hangup' : 'a Connect to the reception';
    console.log(`\n⚠  The ${event.step} step failed (${failure(event.status)}); Exotel takes "When the dynamic URL response fails": ${branch}.`);
  }
  else if (event.type === 'message') console.log(`\n🔊 (the flow's own message, played without Kartha) ${event.text}`);
  else if (event.type === 'sorry') console.log(`\n🔊 (Exotel's own "Say sorry and hangup": its words and language are unverified)`);
  else if (event.type === 'branch' && event.status === 'no_answer') {
    console.log(`\n⚠  The ${event.step} step didn't answer in time; ASSUMED (unverified): Exotel takes its second branch.`);
  }
  else if (event.type === 'branch' && event.step !== 'call-end' && event.status !== 200 && event.status !== 302) {
    // call-end is Async: Exotel doesn't wait for its answer, so its status changes nothing.
    console.log(`\n⚠  The ${event.step} step answered ${event.status}; Exotel takes its second branch, as for a 302.`);
  }
  else if (event.type === 'hangup') console.log(`\n📴 Call ended${endings[event.reason]}.`);
};

async function bookings() {
  const result = await db.query<{ appt_date: string; token: number; starts_at: Date; ends_at: Date; phone: string; doctor: string }>(
    `SELECT a.appt_date::text AS appt_date, a.token, a.starts_at, a.ends_at, a.phone, d.name AS doctor
       FROM appointments a JOIN doctors d ON d.id = a.doctor_id
      WHERE a.business_id = $1 AND a.status <> 'cancelled' ORDER BY a.appt_date, d.menu_key, a.token`,
    [businessId],
  );
  return result.rows;
}

console.log(`Call simulator — ${new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeStyle: 'short', timeZone: TZ }).format(now())} (India)`);
for (const doctor of setup.doctors.filter((d) => d.active)) console.log(`  Key ${doctor.key}: ${doctor.name} — ${describeDoctor(doctor) || 'no sessions'}`);
console.log(`Flows: ${flows.label}.`);
if (failures.length) console.log(`Simulated failures: ${failures.map((f) => `${f.step} ${f.how}${f.left === Infinity ? ' (every time)' : f.left > 1 ? ` (${f.left} times)` : ''}`).join(', ')}.`);
if (assumePassthruNoAnswer) console.log('ASSUMED (unverified): a Passthru that never answers takes its second branch.');
if (reception !== 'answered') console.log(`At the reception: ${reception === 'not_answered' ? 'nobody answers' : 'the caller hangs up while it rings'}.`);
console.log("A simulation of Kartha's code against a model of Exotel's flows: not proof of how a live call behaves.");
console.log(`Calling ${setup.exophone} from ${caller}. Press a key and Enter; Enter alone = no key; q = hang up.`);

try {
  for (let callNumber = 1; ; callNumber++) {
    const call = { callSid: `simcall${String(callNumber).padStart(4, '0')}${randomToken(6).replace(/[^A-Za-z0-9]/g, '')}`, from: caller, to: setup.exophone };
    try {
      await runCall(
        {
          request: (step, digits) => simulatedExotelRequest(step, call, digits),
          async press(prompt) {
            // A prompt that waits a second and doesn't repeat just plays (the read-back, the per-number limit).
            if ((prompt.input_timeout ?? 5) <= 1 && !prompt.repeat_menu) return '';
            if (scripted) return scripted.length ? scripted.shift()! : null;
            const answer = (await ask('   your key › '))?.trim();
            return answer === undefined || answer.toLowerCase() === 'q' ? null : answer.slice(0, 1);
          },
          reception: async () => reception,
          onEvent: show,
        },
        { flows, ...(assumePassthruNoAnswer ? { assume: { passthruNoAnswer: 'second_branch' as const } } : {}) },
      );
    } catch (error) {
      if (!(error instanceof SimulatedNoAnswer)) throw error;
      console.log(
        `\n⛔ The ${error.step} step didn't answer in time. Exotel doesn't document what a Passthru does then, so the simulation stops here (--assume-passthru-no-answer assumes its second branch).`,
      );
    }
    // The call is over: from now on the simulated Exotel reports it completed, and the confirmation goes.
    endedCalls.set(call.callSid, exotelTime(now()));
    while (deferred.length) await deferred.shift()!();
    for (const message of outbox.splice(0)) console.log(`\n${message}`);

    const rows = await bookings();
    console.log(`\nBookings so far (${rows.length}):`);
    for (const r of rows) console.log(`  ${r.appt_date}  ${r.doctor.padEnd(20)} token ${String(r.token).padStart(3)}  ${slotLabel(r.starts_at, r.ends_at, TZ)}  ${r.phone}`);

    if (scripted || !rl) break;
    const again = (await ask('\nAnother call? Enter a caller number, Enter for the same one, or n to stop › '))?.trim();
    if (again === undefined || again.toLowerCase() === 'n') break;
    if (again) caller = normalisePhone(again) ?? caller;
  }
} finally {
  rl?.close();
  await db.close();
  await server.stop();
  await pglite.close();
}
