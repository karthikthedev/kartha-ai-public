/**
 * The phone keypad booking menu. During a call, Exotel's call flow requests one of these URLs per
 * step (GET /api/exotel/<secret>/<step>) and acts on the answer:
 *
 * - Programmable Gather steps answer JSON: what to say, and how many keys to collect;
 * - Passthru steps answer only a status code: 200 takes the flow's "200" branch, 302 the other one;
 * - the Connect step answers JSON with the reception number to put the caller through to, in the format
 *   of Exotel's standard Connect applet with a dynamic URL.
 *
 * The call flows that wire the steps together are described in docs/ARCHITECTURE.md (A5) and acted
 * out by scripts/call-sim.ts. Exotel doesn't sign its requests, so the URLs carry a long secret, the
 * clinic is identified only by the number that was called (never by anything else in the request),
 * and each step finds the call's state by CallSid. Every step answers with a few small queries:
 * Exotel gives a Gather URL 5 seconds before it falls back.
 *
 * Languages: once Google's voices are set up, every prompt is an audio URL spoken by them (voice.ts):
 * English by en-IN-Wavenet-A, Kannada and Hindi by Kore, and the greeting offers all three. An English
 * prompt that Google can't make in time is read by Exotel's text-to-speech instead, with the same words,
 * so the call goes on (sayEnglish()); without Google the whole call is English text-to-speech. A Kannada
 * or Hindi caller never hears English prompts as if nothing happened: when a prompt can't be spoken,
 * they are told so and put through to the reception (say()).
 */
import type { BookingLanguage, CallRetry } from '../../shared/domain.ts';
import type { RequestContext } from '../context.ts';
import { isPgError, maybeOne, pgErrorCodes } from '../db/client.ts';
import { HttpError, json, type RouteParams } from '../http.ts';
import { maskPhone, normalisePhone } from '../phone.ts';
import { safeEqual } from '../security.ts';
import {
  APPOINTMENT_COLUMNS,
  BOOKING_BUSINESS_COLUMNS,
  bookSlot,
  findNextOffer,
  getDoctor,
  listDoctors,
  type AppointmentRow,
  type BookingBusiness,
  type Doctor,
  type Offer,
} from './book.ts';
import { CALL_END_WATCH_MS, confirmationSmsText, confirmationWillFollow, loggableError, promisesConfirmationSms, queueBookingConfirmation, READ_BACK_WATCH_MS, watchCallEnd } from './confirm.ts';
import type { VoicedLanguage } from './format.ts';
import {
  bookedPrompt,
  CHANGE_DOCTOR_KEY,
  doctorMenuPrompt,
  fullPrompt,
  limitPrompt,
  missedMenuPrompt,
  noChoicePrompt,
  noMorePrompt,
  offerPrompt,
  promptText,
  receptionHoldPrompt,
  receptionUnreachablePrompt,
  retrySentence,
  speechFailedEnglish,
  speechFailedPrompt,
  welcomePrompt,
  type Prompt,
} from './prompts.ts';
import { localDate } from './slots.ts';
import { noteCallEndSignal, waitingForCall } from './sms-log.ts';
import { forgetOldVoiceAudio, menuLanguages, prepareLanguage, speak } from './voice.ts';

/**
 * After this many menu steps a caller is put through to reception instead of going round again. It bounds a caller who
 * keeps answering with keys on the menu (asking for the next token again and again, say); one who doesn't answer, or
 * keeps pressing keys that aren't on it, is put through much sooner (WRONG_KEYS_LIMIT).
 */
export const MAX_STEPS = 20;
/**
 * A caller who isn't answering a menu is put through to their clinic's reception instead of hearing it again and again
 * (missedMenu): after a whole menu with no key (it has played three times: once, then twice more starting "Sorry, we
 * didn't get your choice."), or after this many keys in a row that weren't on the menu (each heard back as "Sorry,
 * that key is not on the menu." and the menu again). Any key on the menu starts the count again.
 */
export const WRONG_KEYS_LIMIT = 3;
/**
 * How many times a call is sent to the reception check before it stops trying (F3, docs/ARCHITECTURE.md):
 * the caller's own attempt and one retry. One retry covers a one-off failure (a slow or dropped request);
 * a check that fails twice in a row is most likely failing for good (a wrong URL in the flow, a fault), and
 * each further try would keep the caller on hold for nothing.
 */
export const MAX_RECEPTION_ATTEMPTS = 2;
/**
 * A doctor or booking choice that keeps failing (F5, docs/ARCHITECTURE.md). Exotel sends a failed Passthru
 * down the same branch as a deliberate 302, to the reception check and back to the menu, and the failed step
 * records nothing. Every answer the doctor or booking choice records adds 1 to `steps`, so a menu (the doctor
 * menu or the token offer) after which `steps` hasn't moved went unanswered. call_sessions.unanswered_menus
 * counts such menus in a row, in halves:
 * - `checked`: a menu the reception check found unanswered (it runs once after each failed choice);
 * - `requestedAgain`: a menu requested again with no answer and no reception check in between. That is either a
 *   second request for the same menu (Exotel calls a Gather's Fallback URL, the same URL, when the first request
 *   is slow or fails, even if it did its work) or a new visit after the reception check failed too. Exotel's
 *   request carries nothing that tells the two apart, so it counts half.
 * At `limit`, two whole menus: the reception check puts the call through to its clinic's own reception, and a
 * menu reached at the limit (the check failing too) hands the call to F3's retry and apology. One failure is
 * retried as before, even with a second request for each menu. A call that has a booking is never counted: the
 * offer reads its booking back (F4).
 */
export const UNANSWERED_MENUS = { checked: 2, requestedAgain: 1, limit: 4 } as const;
/**
 * call_sessions.menu_steps from this value up marks a menu the reception check has counted as unanswered (F5): the
 * menu played at steps = menu_steps - MENU_COUNTED. `steps` never passes MAX_STEPS, so a marked value can't be taken
 * for a step. Keeping the step after the check means an answer recorded after a check that came late (out of
 * order) still starts the count again, without a column of its own.
 */
export const MENU_COUNTED = 1000;
/** Call state is kept this long, then deleted. */
const CALL_SESSION_DAYS = 2;

export const EXOTEL_STEPS = ['menu', 'language', 'doctors', 'doctor', 'offer', 'choice', 'reception', 'connect', 'booked', 'call-end'] as const;
export type ExotelStep = (typeof EXOTEL_STEPS)[number];

type CallSession = {
  call_sid: string;
  caller_phone: string;
  language: BookingLanguage;
  doctor_id: string | null;
  offer_date: string | null;
  offer_token: number | null;
  offers_exhausted: boolean;
  blocked: 'phone_limit' | null;
  wants_reception: boolean;
  steps: number;
  appointment_id: string | null;
  /** Why the next menu is a repeat: set by the step after a menu, read by the menu (Kannada and Hindi). */
  retry: CallRetry | null;
  /**
   * How many times the call has been sent to the reception check to be put through, and one more once those
   * attempts are used up and the caller has heard the apology (F3). Only ever raised (raiseReceptionAttempts).
   */
  reception_attempts: number;
  /**
   * `steps` when the doctor menu or the token offer was last played, or MENU_COUNTED + that once the reception check
   * counted the menu as unanswered; NULL before the call's first menu (F5).
   */
  menu_steps: number | null;
  /** Menus in a row that no doctor or booking choice answered, in halves (UNANSWERED_MENUS, F5). */
  unanswered_menus: number;
  /**
   * Whether the token offer plays the doctor menu, because the caller pressed 3 there to change their doctor: the
   * booking choice then reads the next key as a doctor's. NULL on a database without migration 0013, where callers
   * can't change their doctor at the offer (choosingDoctor()).
   */
  choosing_doctor: boolean | null;
  /**
   * Keys in a row that weren't on the menu (WRONG_KEYS_LIMIT): one more after each such key, 0 after any other answer.
   * NULL on a database without migration 0014, where only MAX_STEPS bounds them (missedMenu()).
   */
  wrong_keys: number | null;
};

/**
 * What a step may change in the call's state: everything but its identity, its reception attempts and its
 * unanswered menus, which have their own updates (raiseReceptionAttempts, countMenu, unansweredMenusAtCheck).
 */
type SessionChanges = Partial<Omit<CallSession, 'call_sid' | 'caller_phone' | 'reception_attempts' | 'menu_steps' | 'unanswered_menus'>>;

type Call = { session: CallSession; business: BookingBusiness; digits: string };

/**
 * reception_attempts (migration 0011), menu_steps and unanswered_menus (0012), choosing_doctor (0013) and wrong_keys
 * (0014) are read through the row as JSON, so a database without those columns still takes calls: its calls count
 * nothing and behave as before F3 and F5 (raiseReceptionAttempts, countMenu), can't change doctor at the offer
 * (canChangeDoctor), and keys that aren't on the menu are bounded only by MAX_STEPS (missedMenu). Apply them before
 * deploying anyway; only then are a reception check, a doctor choice or a booking choice that keeps failing bounded.
 */
const SESSION_COLUMNS =
  "s.call_sid, s.caller_phone, s.language, s.doctor_id, s.offer_date::text AS offer_date, s.offer_token, s.offers_exhausted, s.blocked, s.wants_reception, s.steps, s.appointment_id, s.retry, COALESCE((to_jsonb(s) ->> 'reception_attempts')::int, 0) AS reception_attempts, (to_jsonb(s) ->> 'menu_steps')::int AS menu_steps, COALESCE((to_jsonb(s) ->> 'unanswered_menus')::int, 0) AS unanswered_menus, (to_jsonb(s) ->> 'choosing_doctor')::boolean AS choosing_doctor, (to_jsonb(s) ->> 'wrong_keys')::int AS wrong_keys";
const BUSINESS_COLUMNS = BOOKING_BUSINESS_COLUMNS.split(', ')
  .map((c) => `b.${c}`)
  .join(', ');
const CALL_SID = /^[A-Za-z0-9_-]{8,64}$/;

const notFound = () => new HttpError(404, 'not_found', 'Not found.');

/** What Exotel sent: CallSid, the called and calling numbers, and the keys pressed (Exotel wraps them in quotes). */
function callParams(url: URL) {
  const p = url.searchParams;
  return {
    callSid: (p.get('CallSid') ?? '').trim(),
    to: p.get('To')?.trim() || p.get('CallTo')?.trim() || '',
    from: p.get('CallFrom') ?? p.get('From') ?? '',
    digits: (p.get('digits') ?? '').replace(/"/g, '').trim(),
  };
}

/** Answer for a Passthru applet: only the status matters (200 or 302). */
const passthru = (status: 200 | 302) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * JSON answer for a Gather or Connect applet. Exotel's documentation for both names the Content-Type
 * `application/json`, so it goes without the `charset` parameter that json() adds for the rest of the
 * API; every other header stays as json() sets it.
 */
function exotelJson(body: unknown): Response {
  const response = json(body);
  response.headers.set('Content-Type', 'application/json');
  return response;
}

/** How long a Gather waits for a key (seconds), and how many times it plays again without one. */
type Timing = { timeout: number; repeat: number };
const MENU: Timing = { timeout: 6, repeat: 2 };
/** For a prompt that just plays: a message, then the flow goes on. */
const JUST_PLAY: Timing = { timeout: 1, repeat: 0 };

type GatherPrompt = { text: string } | { audio_url: string };

/**
 * Answer for a Programmable Gather applet: what to play (text or an audio URL), then collect at most one
 * key. `again` is what its repeats play instead (Exotel's repeat_gather_prompt; without it, the same).
 */
function gather(gatherPrompt: GatherPrompt, timing: Timing, again?: GatherPrompt) {
  return exotelJson({
    gather_prompt: gatherPrompt,
    ...(again ? { repeat_gather_prompt: again } : {}),
    max_input_digits: 1,
    finish_on_key: '',
    input_timeout: timing.timeout,
    repeat_menu: timing.repeat,
  });
}

const sorryFirst = (prompt: Prompt, language: BookingLanguage, reason: CallRetry): Prompt => ({ parts: [retrySentence(language, reason), ...prompt.parts] });

/**
 * Says `prompt` (written in the call's language) with Google's voice for that language. A Kannada or
 * Hindi prompt that can't be made sends the caller to the reception (cannotSpeak); an English one is read
 * by Exotel's text-to-speech instead (sayEnglish).
 *
 * A `menu` heard again after a wrong key or none starts with "Sorry, …", and its own repeats (no key
 * within the wait) start with "Sorry, we didn't get your choice". The repeat is only joined from
 * sentences already made (the language step prepares the "sorry" ones), never a second request to Google,
 * so the answer stays within Exotel's 5 seconds.
 */
async function say(ctx: RequestContext, call: Call, prompt: Prompt, timing: Timing, options: { menu?: boolean } = {}): Promise<Response> {
  const { language, retry } = call.session;
  const heard = options.menu && retry ? sorryFirst(prompt, language, retry) : prompt;
  const again = options.menu ? sorryFirst(prompt, language, 'no_key') : undefined;
  if (language === 'en') return sayEnglish(ctx, call, heard, timing, again);
  const spoken = await speak(ctx.deps, call.business.id, heard, language);
  if (!spoken.ok) return cannotSpeak(ctx, call, language, spoken.reason);
  const repeat = again ? await speak(ctx.deps, call.business.id, again, language, { keptSentencesOnly: true }) : null;
  return gather({ audio_url: spoken.url }, timing, repeat?.ok ? { audio_url: repeat.url } : undefined);
}

/**
 * An English prompt in Google's English voice. When Google isn't set up, or can't make the prompt in time
 * (3 seconds, within Exotel's 5), Exotel's text-to-speech reads the same words instead, so the call goes
 * on unchanged. `again` is what the menu's own repeats play.
 */
async function sayEnglish(ctx: RequestContext, call: Call, prompt: Prompt, timing: Timing, again?: Prompt): Promise<Response> {
  const spoken = await speak(ctx.deps, call.business.id, prompt, 'en');
  if (spoken.ok) {
    const repeat = again ? await speak(ctx.deps, call.business.id, again, 'en', { keptSentencesOnly: true }) : null;
    return gather({ audio_url: spoken.url }, timing, repeat?.ok ? { audio_url: repeat.url } : undefined);
  }
  if (spoken.reason !== 'not_configured') console.warn(`[voice] ${ctx.requestId} an English prompt could not be spoken (${spoken.reason}); Exotel's text-to-speech reads it`);
  return gather({ text: promptText(prompt) }, timing, again ? { text: promptText(again) } : undefined);
}

/**
 * A Kannada or Hindi prompt couldn't be spoken (Google failed or was too slow). The caller hears an
 * apology in their language (prepared at the language step, so it needs no request to Google) and the
 * next reception check puts them through, as after too many steps. The offer is cleared, so a key
 * pressed during the apology can't book a token the caller never heard. The Gather's URL-failure branch
 * isn't used for this: it plays no apology, and in the live flows it was last seen to hang up
 * (docs/ARCHITECTURE.md).
 */
async function cannotSpeak(ctx: RequestContext, call: Call, language: VoicedLanguage, reason: string): Promise<Response> {
  console.warn(`[voice] ${ctx.requestId} a ${language} prompt could not be spoken (${reason}); the caller goes to the reception`);
  await updateSession(ctx, call.session.call_sid, { steps: MAX_STEPS, wants_reception: true, offer_date: null, offer_token: null, retry: null, ...choosingDoctor(call.session, false) });
  const sorry = await speak(ctx.deps, call.business.id, speechFailedPrompt(language), language, { cachedOnly: true });
  return gather(sorry.ok ? { audio_url: sorry.url } : { text: promptText(speechFailedEnglish(language, 'reception')) }, JUST_PLAY);
}

/**
 * The token offer was reached with no doctor chosen, and the clinic has several (offer(), F2): the caller's
 * choice at the greeting didn't come through, so no doctor can be chosen for them and no token offered.
 * They hear that their choice didn't get through and go to the reception, as after too many steps; the offer
 * is cleared, so no key pressed now can book.
 *
 * In which language: Kannada or Hindi only when the call has it stored, which only the caller's own choice
 * does (the language step stored it, and only its answer was lost). Otherwise the call's language is just the
 * default, which doesn't say what the caller chose, so every language the greeting offered is spoken, English
 * first, as the greeting does. When those can't be spoken right now, Exotel's text-to-speech says it in
 * English, as for the greeting.
 */
async function noDoctorChosen(ctx: RequestContext, call: Call): Promise<Response> {
  console.warn(`[exotel] ${ctx.requestId} the token offer was reached with no doctor chosen, for clinic ${call.business.id}; the caller goes to the reception`);
  await updateSession(ctx, call.session.call_sid, { steps: MAX_STEPS, wants_reception: true, offer_date: null, offer_token: null, offers_exhausted: false, retry: null, ...choosingDoctor(call.session, false) });
  const { language } = call.session;
  if (language !== 'en') return say(ctx, call, noChoicePrompt([language]), JUST_PLAY);
  const languages = menuLanguages(ctx.deps);
  if (languages.length > 1) {
    const spoken = await speak(ctx.deps, call.business.id, noChoicePrompt(languages), 'en');
    if (spoken.ok) return gather({ audio_url: spoken.url }, JUST_PLAY);
    console.warn(`[voice] ${ctx.requestId} the reception message could not be spoken in every language (${spoken.reason}); it is said in English`);
  }
  return sayEnglish(ctx, call, noChoicePrompt(['en']), JUST_PLAY);
}

/** The clinic whose ExoPhone was called (whether or not its booking is on), or undefined when no clinic uses that number. */
async function clinicCalled(ctx: RequestContext, to: string): Promise<BookingBusiness | undefined> {
  const exophone = normalisePhone(to);
  if (!exophone) return undefined;
  return maybeOne(await ctx.deps.db.query<BookingBusiness>(`SELECT ${BOOKING_BUSINESS_COLUMNS} FROM businesses WHERE exophone = $1`, [exophone]));
}

/**
 * Why the greeting turned a call away. Every reason gets the same 404, so Exotel takes the greeting's
 * URL-failure branch, which should be the Connect (connect(), docs/ARCHITECTURE.md). Logged with the
 * clinic's id, or the called ExoPhone masked when no clinic uses it, and never the caller's number.
 */
type Refusal = 'unknown_number' | 'clinic_deactivated' | 'booking_off' | 'hidden_caller' | 'other_clinic_call';

function refused(ctx: RequestContext, reason: Refusal, where: { businessId?: string; to?: string }): HttpError {
  const exophone = where.to ? normalisePhone(where.to) : null;
  const clinic = where.businessId ? `clinic ${where.businessId}` : exophone ? `ExoPhone ${maskPhone(exophone)}` : 'no readable ExoPhone';
  console.warn(`[exotel] ${ctx.requestId} greeting refused (${reason}) for ${clinic}; Exotel takes the greeting's failure branch`);
  return notFound();
}

/** This call's state and clinic. The called number, when Exotel sends it, must be the clinic's. */
async function loadCall(ctx: RequestContext, options: { allowDisabled?: boolean } = {}): Promise<Call> {
  const params = callParams(ctx.url);
  if (!CALL_SID.test(params.callSid)) throw notFound();
  const row = maybeOne(
    await ctx.deps.db.query<CallSession & BookingBusiness>(
      `SELECT ${SESSION_COLUMNS}, ${BUSINESS_COLUMNS} FROM call_sessions s JOIN businesses b ON b.id = s.business_id WHERE s.call_sid = $1`,
      [params.callSid],
    ),
  );
  if (!row) throw notFound();
  if (params.to && normalisePhone(params.to) !== row.exophone) throw notFound();
  // A clinic Kartha has deactivated is treated like one that switched booking off.
  if ((!row.booking_enabled || row.deactivated_at) && !options.allowDisabled) throw notFound();
  const { call_sid, caller_phone, language, doctor_id, offer_date, offer_token, offers_exhausted, blocked, wants_reception, steps, appointment_id, retry, reception_attempts, menu_steps, unanswered_menus, choosing_doctor, wrong_keys, ...business } = row;
  return {
    session: { call_sid, caller_phone, language, doctor_id, offer_date, offer_token, offers_exhausted, blocked, wants_reception, steps, appointment_id, retry, reception_attempts, menu_steps, unanswered_menus, choosing_doctor, wrong_keys },
    business: business as BookingBusiness,
    digits: params.digits,
  };
}

/**
 * call_sessions.choosing_doctor set to `value`, as a change for updateSession, or nothing on a database without
 * migration 0013 (the session read it as NULL), where writing it would fail the step.
 */
const choosingDoctor = (session: CallSession, value: boolean): SessionChanges => (session.choosing_doctor === null ? {} : { choosing_doctor: value });

/**
 * call_sessions.wrong_keys after an answer whose retry reason is `retry`, as a change for updateSession: one more after a
 * key that wasn't on the menu, 0 after any other answer; nothing on a database without migration 0014 (the session read
 * it as NULL). Two copies of the same request write the same value, so a repeated request counts once.
 */
const wrongKeysAfter = (session: CallSession, retry: CallRetry | null): { wrong_keys?: number } =>
  session.wrong_keys === null ? {} : { wrong_keys: retry === 'wrong_key' ? session.wrong_keys + 1 : 0 };

/** Whether the clinic takes bookings by phone right now: booking on, and not deactivated by Kartha. */
const bookingOpen = (business: BookingBusiness) => business.booking_enabled && !business.deactivated_at;

async function updateSession(ctx: RequestContext, callSid: string, changes: SessionChanges): Promise<void> {
  const entries = Object.entries(changes);
  if (!entries.length) return;
  const sets = entries.map(([column], i) => `${column} = $${i + 2}`);
  await ctx.deps.db.query(`UPDATE call_sessions SET ${sets.join(', ')}, updated_at = $${entries.length + 2} WHERE call_sid = $1`, [
    callSid,
    ...entries.map(([, value]) => value),
    ctx.deps.now(),
  ]);
}

/**
 * Raises the call's reception attempts to at least `attempt` (F3), for the call's own clinic and CallSid only.
 * It never lowers them, so no key pressed and no return to a menu can reset the count, and two copies of the
 * same request, which both ask for the same number, count once.
 */
async function raiseReceptionAttempts(ctx: RequestContext, call: Call, attempt: number): Promise<void> {
  try {
    await ctx.deps.db.query(
      `UPDATE call_sessions SET reception_attempts = GREATEST(reception_attempts, $3), updated_at = $4 WHERE business_id = $1 AND call_sid = $2`,
      [call.business.id, call.session.call_sid, attempt, ctx.deps.now()],
    );
  } catch (error) {
    // A database without migration 0011: nothing is counted, and the call goes on as before F3.
    if (!isPgError(error, pgErrorCodes.undefinedColumn)) throw error;
    console.error(`[exotel] ${ctx.requestId} call_sessions.reception_attempts is missing (migration 0011): a reception check that keeps failing is not bounded`);
    return;
  }
  call.session.reception_attempts = Math.max(call.session.reception_attempts, attempt);
}

/**
 * The doctor menu or the token offer was reached on a call already sent to the reception (F3,
 * docs/ARCHITECTURE.md). A reception check that puts a call through never comes back here, so the check
 * failed: Exotel takes the check's second branch, back to the start of the flow, whatever went wrong (an
 * error, no answer it could use). The 20-step limit is enforced in that same check, so it can't end this
 * loop; the attempts counted on the call do, raised here before the next one is made:
 *
 * - attempts left: "Please hold while we connect you to the reception.", and the doctor or booking choice
 *   that follows sends the call to the check again, whatever key is pressed;
 * - attempts used up: an apology, and the choice that follows sends the call away from the check to the next
 *   Gather (the token offer, or the read-back), which fails on purpose;
 * - after the apology: this step fails on purpose (404), and Exotel takes the Gather's URL-failure branch.
 *   Built as recommended, that is the Connect, which puts the caller through to this clinic's own reception
 *   without the reception check; where it is still Hangup, the call ends.
 *
 * The count is saved before the answer: if it can't be, this step fails, and Exotel leaves the loop through
 * that same failure branch. Nothing here can book: no offer is played, and the choice books nothing while
 * the call is on its way to the reception.
 */
async function receptionRetry(ctx: RequestContext, call: Call): Promise<Response> {
  const made = call.session.reception_attempts;
  const clinic = `clinic ${call.business.id}`;
  if (made > MAX_RECEPTION_ATTEMPTS) {
    console.warn(`[exotel] ${ctx.requestId} reception attempts used up for a call to ${clinic}; this step fails so that Exotel's failure branch takes the call`);
    throw notFound();
  }
  const attempt = made + 1;
  await raiseReceptionAttempts(ctx, call, attempt);
  if (attempt <= MAX_RECEPTION_ATTEMPTS) {
    console.warn(`[exotel] ${ctx.requestId} the reception check didn't put a call to ${clinic} through; trying again (attempt ${attempt} of ${MAX_RECEPTION_ATTEMPTS})`);
    return say(ctx, call, receptionHoldPrompt(call.session.language), JUST_PLAY);
  }
  console.warn(`[exotel] ${ctx.requestId} the reception check didn't put a call to ${clinic} through in ${MAX_RECEPTION_ATTEMPTS} attempts; the caller hears an apology`);
  return receptionUnreachable(ctx, call);
}

/**
 * The apology once the reception attempts are used up (F3), in the call's language: "Sorry, because of a
 * technical problem we can't continue right now." Kannada's and Hindi's sentence is kept ready from the
 * language step, so it needs no request to Google. It promises no connection, because what follows depends
 * on the Exotel flows (receptionRetry). A Kannada or Hindi apology that can't be spoken is said in English,
 * saying why first, as the read-back does.
 */
async function receptionUnreachable(ctx: RequestContext, call: Call): Promise<Response> {
  const { language } = call.session;
  if (language === 'en') return sayEnglish(ctx, call, receptionUnreachablePrompt('en'), JUST_PLAY);
  const spoken = await speak(ctx.deps, call.business.id, receptionUnreachablePrompt(language), language);
  if (spoken.ok) return gather({ audio_url: spoken.url }, JUST_PLAY);
  console.warn(`[voice] ${ctx.requestId} a ${language} apology could not be spoken (${spoken.reason}); said in English`);
  return gather({ text: promptText({ parts: [...speechFailedEnglish(language, 'apology').parts, ...receptionUnreachablePrompt('en').parts] }) }, JUST_PLAY);
}

/**
 * A doctor or booking choice on a call already sent to the reception (F3): no key chooses a doctor or books.
 * 302 sends the call to the reception check again while it has attempts left; once they are used up (the
 * caller has heard the apology), 200 sends it away from the check, to the next Gather, which fails on purpose.
 * It changes nothing, so a repeated request answers the same.
 */
const onWayToReception = (call: Call) => passthru(call.session.reception_attempts > MAX_RECEPTION_ATTEMPTS ? 200 : 302);

/**
 * What the call's unanswered menus become when the doctor menu or the token offer is played (F5), from the call's
 * state as the menu's request loaded it:
 * - the call's first menu (menu_steps NULL): unchanged, so 0;
 * - the reception check counted the last menu (menu_steps from MENU_COUNTED up): unchanged when no answer was recorded
 *   since that menu (the menu after a failed choice); back to 0 when one was (a check that came late counted a menu
 *   the caller then answered);
 * - no answer recorded since the last menu (`steps` hasn't moved) and no check counted it: `requestedAgain` more. That
 *   is a second request for the same menu, or a new visit after the reception check failed too; nothing in Exotel's
 *   request tells which;
 * - an answer recorded since the last menu: back to 0.
 */
function unansweredAtMenu(s: CallSession): { count: number; askedAgain: boolean } {
  if (s.menu_steps === null) return { count: s.unanswered_menus, askedAgain: false };
  if (s.menu_steps >= MENU_COUNTED) return { count: s.menu_steps - MENU_COUNTED === s.steps ? s.unanswered_menus : 0, askedAgain: false };
  if (s.menu_steps === s.steps) return { count: s.unanswered_menus + UNANSWERED_MENUS.requestedAgain, askedAgain: true };
  return { count: 0, askedAgain: false };
}

/**
 * The doctor menu or the token offer is being played (F5): counts it (unansweredAtMenu), records `steps` as the menu's,
 * and returns the call's unanswered menus, in one update for the call's own clinic and CallSid. The update applies only
 * while the call is exactly as this request loaded it (steps, menu_steps, unanswered_menus). When anything changed in
 * between (the caller's next answer, a reception check, or a copy of this request came first), this request is out of
 * date: it counts nothing and the menu is played uncounted (null). So two copies that loaded the call at the same time
 * count once, and a menu request held up until after the caller's next answer can't make that answer look unanswered.
 *
 * A database without migration 0012: nothing is counted (null), and the call goes on as before F5. Any other failure
 * to save is logged and fails this menu, so that Exotel takes its URL-failure branch.
 */
async function countMenu(ctx: RequestContext, call: Call): Promise<number | null> {
  const { session, business } = call;
  const { count, askedAgain } = unansweredAtMenu(session);
  let row: { unanswered_menus: number } | undefined;
  try {
    row = maybeOne(
      await ctx.deps.db.query<{ unanswered_menus: number }>(
        `UPDATE call_sessions SET unanswered_menus = $3, menu_steps = $4, updated_at = $5
         WHERE business_id = $1 AND call_sid = $2 AND steps = $4 AND menu_steps IS NOT DISTINCT FROM $6 AND unanswered_menus = $7
         RETURNING unanswered_menus`,
        [business.id, session.call_sid, count, session.steps, ctx.deps.now(), session.menu_steps, session.unanswered_menus],
      ),
    );
  } catch (error) {
    if (isPgError(error, pgErrorCodes.undefinedColumn)) {
      console.error(`[exotel] ${ctx.requestId} call_sessions.unanswered_menus is missing (migration 0012): a doctor or booking choice that keeps failing is not bounded`);
      return null;
    }
    console.error(`[exotel] ${ctx.requestId} a menu for a call to clinic ${business.id} could not be counted (${loggableError(error)}); the menu fails, so that Exotel's failure branch takes the call`);
    throw error;
  }
  if (!row) {
    console.warn(
      `[exotel] ${ctx.requestId} a call to clinic ${business.id} changed after this menu was asked for (the caller's next answer, a reception check or a copy of this request came first); the menu is not counted`,
    );
    return null;
  }
  if (askedAgain) {
    console.warn(
      `[exotel] ${ctx.requestId} a menu was asked for again on a call to clinic ${business.id} with no answer recorded since (a second request for it, or a reception check that failed too); unanswered menus ${count} of ${UNANSWERED_MENUS.limit} (in halves)`,
    );
  }
  session.menu_steps = session.steps;
  session.unanswered_menus = count;
  return count;
}

/**
 * A menu reached with the call's unanswered menus at the limit (F5): the reception check didn't put the call
 * through (it failed too, or its answer was lost), or the menu was asked for again and again. The call goes on as
 * one whose reception check failed (F3): its first attempt counts as made, the caller hears the hold message and
 * is tried once more, then the apology, then a menu that fails on purpose (receptionRetry). From now on no key
 * chooses a doctor or books.
 */
async function unansweredMenusToReception(ctx: RequestContext, call: Call): Promise<Response> {
  console.warn(`[exotel] ${ctx.requestId} menus went unanswered on a call to clinic ${call.business.id} and it wasn't put through; it goes on as a call whose reception check failed`);
  await raiseReceptionAttempts(ctx, call, 1);
  return receptionRetry(ctx, call);
}

/**
 * Whether the call has a booking although its booking choice recorded no answer (F5): the choice saved the booking
 * and then failed before recording its answer on the call's state. The booking is found by the call's clinic and
 * CallSid (bookingOfCall, F4's lookup). Such a choice is not counted as unanswered and never puts the call through:
 * the reception check answers 302, and the token offer reads the booking back (F4).
 */
async function bookedAnyway(ctx: RequestContext, call: Call): Promise<boolean> {
  if (!(await bookingOfCall(ctx, call))) return false;
  console.warn(
    `[exotel] ${ctx.requestId} a call to clinic ${call.business.id} has a booking although its booking choice recorded no answer (the choice failed after saving it); not counted as unanswered, and the token offer reads the booking back`,
  );
  return true;
}

/** Whether `unanswered` menus put the call through (F5): at the limit, unless the call has a booking (bookedAnyway). */
async function throughUnlessBooked(ctx: RequestContext, call: Call, unanswered: number): Promise<boolean> {
  return unanswered >= UNANSWERED_MENUS.limit && !(await bookedAnyway(ctx, call));
}

/**
 * At the reception check (F5): whether to put the call through because the menus before it went unanswered. The step
 * before this check is the doctor or booking choice:
 * - it recorded an answer: `steps` has moved since the menu, and nothing is counted;
 * - it recorded none, but the call has a booking (bookedAnyway): nothing is counted, and the offer reads it back;
 * - otherwise it failed, and the menu counts as unanswered, once: menu_steps becomes MENU_COUNTED + steps in the same
 *   update. That update applies only while the call is as this check loaded it (its steps and menu_steps), so a check
 *   held up until the caller had answered, or had reached the next menu, counts nothing, and a copy of this check
 *   counts nothing more and answers the same.
 * Puts the call through once the unanswered menus reach the limit, after two failures in a row. A failure to save
 * fails the check, and the next menu counts the menu as asked for again.
 */
async function unansweredMenusAtCheck(ctx: RequestContext, call: Call): Promise<boolean> {
  const { session, business } = call;
  const menuSteps = session.menu_steps;
  // No menu yet on this call (or a database without 0012).
  if (menuSteps === null) return false;
  if (menuSteps >= MENU_COUNTED) {
    // The menu was counted already, by a copy of this check or by one that came early: the same answer. An answer
    // recorded since then means a 302 the choice meant.
    if (menuSteps - MENU_COUNTED !== session.steps) return false;
    return throughUnlessBooked(ctx, call, session.unanswered_menus);
  }
  // The doctor or booking choice recorded an answer: a 302 it meant.
  if (menuSteps !== session.steps) return false;
  if (await bookedAnyway(ctx, call)) return false;
  let row: { unanswered_menus: number } | undefined;
  try {
    row = maybeOne(
      await ctx.deps.db.query<{ unanswered_menus: number }>(
        `UPDATE call_sessions SET unanswered_menus = unanswered_menus + $3, menu_steps = steps + $4, updated_at = $5
         WHERE business_id = $1 AND call_sid = $2 AND steps = $6 AND menu_steps = $6
         RETURNING unanswered_menus`,
        [business.id, session.call_sid, UNANSWERED_MENUS.checked, MENU_COUNTED, ctx.deps.now(), session.steps],
      ),
    );
  } catch (error) {
    console.error(`[exotel] ${ctx.requestId} an unanswered menu on a call to clinic ${business.id} could not be counted (${loggableError(error)}); the reception check fails, and the next menu counts it`);
    throw error;
  }
  if (!row) {
    const now = maybeOne(
      await ctx.deps.db.query<{ steps: number; menu_steps: number | null; unanswered_menus: number }>(
        `SELECT steps, menu_steps, unanswered_menus FROM call_sessions WHERE business_id = $1 AND call_sid = $2`,
        [business.id, session.call_sid],
      ),
    );
    // A copy of this check counted the menu first: answer as it did.
    if (now && now.menu_steps === now.steps + MENU_COUNTED) return throughUnlessBooked(ctx, call, now.unanswered_menus);
    console.warn(`[exotel] ${ctx.requestId} a call to clinic ${business.id} changed after this reception check was asked for (the caller's next answer or menu came first); nothing is counted`);
    return false;
  }
  const through = row.unanswered_menus >= UNANSWERED_MENUS.limit;
  console.warn(
    `[exotel] ${ctx.requestId} the doctor or booking choice didn't answer a menu on a call to clinic ${business.id}; unanswered menus ${row.unanswered_menus} of ${UNANSWERED_MENUS.limit} (in halves): ${through ? "put through to the clinic's reception" : 'the menu again'}`,
  );
  return through;
}

/**
 * The booking this call has made, if any. A call books at most once (appointments_call_key: one booking per
 * clinic and CallSid), so it is found by the call's CallSid. That holds even when the 200 that booked it never
 * reached Exotel, which then goes on to the reception check and the token offer (F4,
 * docs/ARCHITECTURE.md), and even when the call's state wasn't updated after the booking was saved. Found
 * that way, it is recorded on the call's state too.
 */
async function bookingOfCall(ctx: RequestContext, call: Call): Promise<AppointmentRow | undefined> {
  const appointment = maybeOne(
    await ctx.deps.db.query<AppointmentRow>(`SELECT ${APPOINTMENT_COLUMNS} FROM appointments WHERE business_id = $1 AND call_sid = $2`, [
      call.business.id,
      call.session.call_sid,
    ]),
  );
  if (appointment && call.session.appointment_id !== appointment.id) {
    await updateSession(ctx, call.session.call_sid, { appointment_id: appointment.id });
    call.session.appointment_id = appointment.id;
  }
  return appointment;
}

async function sessionDoctor(ctx: RequestContext, call: Call): Promise<Doctor | undefined> {
  if (!call.session.doctor_id) return undefined;
  const doctor = await getDoctor(ctx.deps.db, call.business.id, call.session.doctor_id);
  return doctor?.active ? doctor : undefined;
}

const currentOffer = (s: CallSession) => (s.offer_date && s.offer_token ? { date: s.offer_date, token: s.offer_token } : null);
const offerColumns = (offer: Offer | null) => ({ offer_date: offer?.date ?? null, offer_token: offer?.token ?? null });

// ---------- Steps ----------

/** Gather: the call starts. Remembers the caller, greets them and offers the language menu. */
async function menu(ctx: RequestContext): Promise<Response> {
  const params = callParams(ctx.url);
  if (!CALL_SID.test(params.callSid)) throw notFound();
  const business = await clinicCalled(ctx, params.to);
  if (!business) throw refused(ctx, 'unknown_number', { to: params.to });
  if (business.deactivated_at) throw refused(ctx, 'clinic_deactivated', { businessId: business.id });
  if (!business.booking_enabled) throw refused(ctx, 'booking_off', { businessId: business.id });
  const fromDigits = params.from.replace(/[^\d+]/g, '');
  const caller = normalisePhone(params.from) ?? (fromDigits.length >= 6 && fromDigits.length <= 20 ? fromDigits : null);
  // A hidden number can't book: the failure branch's Connect puts the caller through to this clinic's reception.
  if (!caller) throw refused(ctx, 'hidden_caller', { businessId: business.id });
  const now = ctx.deps.now();
  await ctx.deps.db.query(
    `INSERT INTO call_sessions (call_sid, business_id, caller_phone, created_at, updated_at) VALUES ($1, $2, $3, $4, $4) ON CONFLICT (call_sid) DO NOTHING`,
    [params.callSid, business.id, caller, now],
  );
  const owner = maybeOne(await ctx.deps.db.query<{ business_id: string }>(`SELECT business_id FROM call_sessions WHERE call_sid = $1`, [params.callSid]));
  if (owner?.business_id !== business.id) throw refused(ctx, 'other_clinic_call', { businessId: business.id });
  // Housekeeping on one greeting in 20, after the answer: it never holds up the greeting, which Exotel waits for at
  // most 5 seconds, and a failure in it never fails the greeting (it is logged).
  if (Math.random() < 0.05) {
    ctx.defer(async () => {
      await ctx.deps.db.query(`DELETE FROM call_sessions WHERE created_at < $1`, [new Date(now.getTime() - CALL_SESSION_DAYS * 86_400_000)]);
      await forgetOldVoiceAudio(ctx.deps);
    });
  }
  // With Google's voices set up, the greeting offers each language in that language and waits for one
  // key: 5 seconds, then once more. Without them (or if the greeting can't be made right now) it is
  // English text-to-speech, offers no languages it couldn't speak, and just plays. With no key the call
  // goes on in English.
  const languages = menuLanguages(ctx.deps);
  if (languages.length > 1) {
    const spoken = await speak(ctx.deps, business.id, welcomePrompt(business.name, languages), 'en');
    if (spoken.ok) return gather({ audio_url: spoken.url }, { timeout: 5, repeat: 1 });
    console.warn(`[voice] ${ctx.requestId} the greeting could not be spoken (${spoken.reason}); it offers English only`);
  }
  return gather({ text: promptText(welcomePrompt(business.name, ['en'])) }, JUST_PLAY);
}

/**
 * Passthru after the greeting: stores the language for the rest of the call and its booking (1 English,
 * 2 Kannada, 3 Hindi, when the greeting offers them; no key or any other key: English), and gets that
 * language's "sorry" sentences (and Kannada's or Hindi's apology) ready after answering, when Google's
 * voices are set up. 200 → doctor menu; 302 → straight to tokens (one doctor).
 */
async function language(ctx: RequestContext): Promise<Response> {
  const call = await loadCall(ctx);
  const offered = menuLanguages(ctx.deps);
  const chosen: BookingLanguage = offered[Number(call.digits) - 1] ?? 'en';
  const doctors = await listDoctors(ctx.deps.db, call.business.id);
  const only = doctors.length === 1 ? doctors[0] : null;
  await updateSession(ctx, call.session.call_sid, {
    language: chosen,
    ...(only ? { doctor_id: only.id, offer_date: null, offer_token: null, offers_exhausted: false } : {}),
  });
  if (offered.length > 1) ctx.defer(() => prepareLanguage(ctx.deps, call.business.id, chosen));
  return passthru(doctors.length > 1 ? 200 : 302);
}

/**
 * Whether the doctor menu or the token offer, about to play again, puts the caller through to the reception instead,
 * and why (WRONG_KEYS_LIMIT): `no_key` when the whole menu before it went by with no key, its repeats included;
 * `wrong_key` when the last WRONG_KEYS_LIMIT keys in a row weren't on the menu. Otherwise null: the menu plays,
 * starting "Sorry, …" after a key that wasn't on it. On a database without migration 0014 wrong keys aren't counted,
 * and that is logged.
 */
function missedMenu(ctx: RequestContext, call: Call): CallRetry | null {
  const { retry, wrong_keys } = call.session;
  if (retry === 'no_key') return 'no_key';
  if (retry !== 'wrong_key') return null;
  if (wrong_keys === null) {
    console.error(`[exotel] ${ctx.requestId} call_sessions.wrong_keys is missing (migration 0014): keys pressed again and again that aren't on the menu are bounded only by the step limit`);
    return null;
  }
  return wrong_keys >= WRONG_KEYS_LIMIT ? 'wrong_key' : null;
}

/**
 * Instead of a menu the caller isn't answering (missedMenu): "Sorry, we didn't get your choice." or "Sorry, that key is
 * not on the menu.", then "Please hold while we connect you to the reception.", in the call's language; it just plays.
 * The call's first reception attempt is counted before the answer (F3), so the doctor or booking choice that follows
 * sends it to the reception check whatever key is pressed during the message: nothing is chosen or booked, and the
 * offer is cleared too. If that check fails, the call goes on as any call sent to the reception (receptionRetry). If
 * the count can't be saved, this step fails and Exotel takes its URL-failure branch.
 */
async function missedMenuToReception(ctx: RequestContext, call: Call, reason: CallRetry): Promise<Response> {
  const why = reason === 'no_key' ? 'a whole menu went by with no key' : `${WRONG_KEYS_LIMIT} keys in a row weren't on the menu`;
  console.warn(`[exotel] ${ctx.requestId} ${why} on a call to clinic ${call.business.id}; the caller goes to the reception`);
  await updateSession(ctx, call.session.call_sid, {
    steps: MAX_STEPS,
    wants_reception: true,
    offer_date: null,
    offer_token: null,
    offers_exhausted: false,
    retry: null,
    ...choosingDoctor(call.session, false),
    ...wrongKeysAfter(call.session, null),
  });
  await raiseReceptionAttempts(ctx, call, 1);
  return say(ctx, call, missedMenuPrompt(call.session.language, reason), JUST_PLAY);
}

/** Gather: "For Dr. Ramesh press 1…". */
async function doctors(ctx: RequestContext): Promise<Response> {
  const call = await loadCall(ctx);
  if (call.session.reception_attempts > 0) return receptionRetry(ctx, call);
  // A doctor choice that keeps failing (F5).
  const unanswered = await countMenu(ctx, call);
  if (unanswered !== null && unanswered >= UNANSWERED_MENUS.limit) return unansweredMenusToReception(ctx, call);
  // A caller who isn't answering: the reception, not the same menu again and again.
  const missed = missedMenu(ctx, call);
  if (missed) return missedMenuToReception(ctx, call, missed);
  const list = await listDoctors(ctx.deps.db, call.business.id);
  return say(ctx, call, doctorMenuPrompt(list, call.session.language), MENU, { menu: true });
}

/**
 * Records the answer to a doctor menu, wherever it was played: the doctor flow's own menu, or the token offer's
 * when the caller pressed 3 to change their doctor. A key 1–8 that is an active doctor's chooses them (the token
 * offer then names them, so the caller can still change their mind before anything is booked); 9 asks for the
 * reception; any other key, or none, is recorded as such and the menu plays again. Returns the doctor chosen.
 * An answer the reception check will put through (9, or too many steps) is the call's first reception attempt (F3).
 */
async function doctorAnswer(ctx: RequestContext, call: Call): Promise<Doctor | undefined> {
  const key = /^[1-8]$/.test(call.digits) ? Number(call.digits) : null;
  const chosen = key ? (await listDoctors(ctx.deps.db, call.business.id)).find((d) => d.menuKey === key) : undefined;
  const retry = chosen || call.digits === '9' ? null : call.digits ? ('wrong_key' as const) : ('no_key' as const);
  const changes = {
    steps: call.session.steps + 1,
    wants_reception: call.digits === '9',
    retry,
    ...wrongKeysAfter(call.session, retry),
    ...(chosen ? { doctor_id: chosen.id, offer_date: null, offer_token: null, offers_exhausted: false, blocked: null, ...choosingDoctor(call.session, false) } : {}),
  };
  await updateSession(ctx, call.session.call_sid, changes);
  if (!chosen && (changes.wants_reception || changes.steps >= MAX_STEPS)) await raiseReceptionAttempts(ctx, call, 1);
  return chosen;
}

/** Passthru after the doctor menu. 200 → tokens for the chosen doctor; 302 → reception check (9, or an unknown key). */
async function doctor(ctx: RequestContext): Promise<Response> {
  const call = await loadCall(ctx);
  if (call.session.reception_attempts > 0) return onWayToReception(call);
  return passthru((await doctorAnswer(ctx, call)) ? 200 : 302);
}

/**
 * Gather: offers a token. Replays the current offer while it is still free, moves to the next free one
 * when it was taken meanwhile, and starts from the first free token when there is no offer yet.
 *
 * A call that has already booked is never offered another token: Exotel comes back here when the 200 that
 * booked it was lost (the choice step's second branch, through the reception check), and the token the call
 * booked would look taken. The caller hears their booking read back instead, then the flow goes on to the
 * choice step, which answers 200, and the read-back step.
 */
async function offer(ctx: RequestContext): Promise<Response> {
  // A call that has booked hears its booking read back, even when the clinic switched booking off or was deactivated
  // after the booking was saved; any other call to such a clinic is turned away here, as at every menu.
  const call = await loadCall(ctx, { allowDisabled: true });
  const booking = await bookingOfCall(ctx, call);
  if (booking) return readBack(ctx, call, booking);
  if (!bookingOpen(call.business)) throw notFound();
  // Sent to the reception and back here: that reception check failed (F3).
  if (call.session.reception_attempts > 0) return receptionRetry(ctx, call);
  // A booking choice that keeps failing (F5). A booking read back (above) is never counted: F4 stays as it is.
  const unanswered = await countMenu(ctx, call);
  if (unanswered !== null && unanswered >= UNANSWERED_MENUS.limit) return unansweredMenusToReception(ctx, call);
  // A caller who isn't answering: the reception, not the same offer again and again.
  const missed = missedMenu(ctx, call);
  if (missed) return missedMenuToReception(ctx, call, missed);
  const { language } = call.session;
  if (call.session.blocked === 'phone_limit') return say(ctx, call, limitPrompt(language), JUST_PLAY);
  const menu = { menu: true };
  const active = await listDoctors(ctx.deps.db, call.business.id);
  // The caller pressed 3 at an offer to change their doctor: the doctor menu, whose key the booking choice records.
  if (call.session.choosing_doctor) return say(ctx, call, doctorMenuPrompt(active, language), MENU, menu);
  let doc = active.find((d) => d.id === call.session.doctor_id);
  if (!doc && !call.session.doctor_id) {
    // No doctor was ever chosen on this call: the language step (which chooses a clinic's only doctor, and
    // otherwise leads to the doctor menu) didn't come through, and Exotel came here instead (F2,
    // docs/ARCHITECTURE.md). Never "no free tokens" for a doctor whose tokens were never looked at.
    if (active.length > 1) return noDoctorChosen(ctx, call);
    if (active.length === 1) {
      // The language step's own rule: a clinic's only active doctor is chosen for the caller.
      console.warn(`[exotel] ${ctx.requestId} the token offer was reached with no doctor chosen; clinic ${call.business.id}'s only doctor is chosen`);
      doc = active[0];
      await updateSession(ctx, call.session.call_sid, { doctor_id: doc.id, offer_date: null, offer_token: null, offers_exhausted: false });
      call.session = { ...call.session, doctor_id: doc.id, offer_date: null, offer_token: null, offers_exhausted: false };
    }
  }
  const choices = { changeDoctor: canChangeDoctor(ctx, call, active) };
  if (call.session.offers_exhausted) return say(ctx, call, noMorePrompt(language, choices), MENU, menu);
  if (!doc) {
    // The caller's doctor was switched off during the call (or the clinic has no active doctor): none of their
    // tokens can be booked. The offer is cleared, so no key can book it, and the caller hears that this doctor has
    // no free tokens, by name, with the other doctors to choose from when there are any.
    if (currentOffer(call.session)) await updateSession(ctx, call.session.call_sid, offerColumns(null));
    const gone = call.session.doctor_id ? await getDoctor(ctx.deps.db, call.business.id, call.session.doctor_id) : undefined;
    return say(ctx, call, fullPrompt(language, choices, gone), MENU, menu);
  }
  const now = ctx.deps.now();
  const current = currentOffer(call.session);
  // Searching from just before the current token returns it again if it is still free.
  const next = await findNextOffer(ctx.deps.db, { business: call.business, doctor: doc, now, after: current && { date: current.date, token: current.token - 1 } });
  if (next?.date !== current?.date || next?.token !== current?.token) await updateSession(ctx, call.session.call_sid, offerColumns(next));
  if (!next) return say(ctx, call, fullPrompt(language, choices, doc), MENU, menu);
  return say(ctx, call, offerPrompt(next, localDate(now, call.business.timezone), call.business.timezone, language, doc, choices), MENU, menu);
}

/**
 * Whether a menu about the call's doctor's tokens offers "Press 3 to choose a different doctor": the clinic has an
 * active doctor other than the call's, and the call can change its doctor at the offer, which needs migration 0013
 * (call_sessions.choosing_doctor). Without that migration the offer works as before, without key 3, and that is
 * logged.
 */
function canChangeDoctor(ctx: RequestContext, call: Call, active: Doctor[]): boolean {
  if (!active.some((d) => d.id !== call.session.doctor_id)) return false;
  if (call.session.choosing_doctor !== null) return true;
  console.error(`[exotel] ${ctx.requestId} call_sessions.choosing_doctor is missing (migration 0013): callers can't change their doctor at the token offer`);
  return false;
}

/**
 * Passthru after an offer. 1 books the offered token: 200 → read the booking back. Anything else
 * answers 302 → reception check, which sends 9 to reception and everything else back to the offer:
 * 2 moves the offer on first; 3 (when offered) asks for the doctor menu; a token someone else just took
 * is replaced by the next free one. While the offer plays the doctor menu, the key chooses a doctor and
 * never books (doctorAnswer).
 */
async function choice(ctx: RequestContext): Promise<Response> {
  const call = await loadCall(ctx, { allowDisabled: true });
  const { session, business } = call;
  // Already booked on this call: a repeated request, or one after an answer that never reached Exotel. Answered
  // even when the clinic switched booking off since, so that the read-back follows.
  if (session.appointment_id || (await bookingOfCall(ctx, call))) return passthru(200);
  if (!bookingOpen(business)) throw notFound();
  // On its way to the reception (F3): no key books.
  if (session.reception_attempts > 0) return onWayToReception(call);
  // The offer played the doctor menu (the caller pressed 3): the key chooses a doctor, and nothing is booked. Always
  // 302, so the reception check sends 9 to the reception and anything else back to the offer, which names the doctor.
  if (session.choosing_doctor) {
    await doctorAnswer(ctx, call);
    return passthru(302);
  }
  const current = currentOffer(session);
  // 3 asks for the doctor menu when the menu just heard offered it (the offer step's canChangeDoctor).
  const changeDoctor =
    call.digits === String(CHANGE_DOCTOR_KEY) &&
    !session.blocked &&
    session.choosing_doctor !== null &&
    (await listDoctors(ctx.deps.db, business.id)).some((d) => d.id !== session.doctor_id);
  // Every answer records the step, whether to go to reception (read by the reception check next: on 9,
  // or once a caller who can't book has heard why), and whether the key was on the menu just heard: an
  // offer takes 1, 2 and 9; "no more tokens" 1 and 9; "no free tokens" only 9; each also 3 when offered.
  const keys = [...(session.offers_exhausted ? ['1', '9'] : current ? ['1', '2', '9'] : ['9']), ...(changeDoctor ? [String(CHANGE_DOCTOR_KEY)] : [])];
  const retry = keys.includes(call.digits) ? null : call.digits ? ('wrong_key' as const) : ('no_key' as const);
  const base = {
    steps: session.steps + 1,
    wants_reception: call.digits === '9' || session.blocked !== null,
    retry,
    ...wrongKeysAfter(session, retry),
  };
  const doc = call.digits === '1' || call.digits === '2' ? await sessionDoctor(ctx, call) : undefined;
  // Every 302 goes to the reception check. One it will put through (9, a caller who can't book, too many
  // steps) is the call's first reception attempt, counted before the check is asked (F3).
  const toReceptionCheck = async (changes: SessionChanges) => {
    await updateSession(ctx, session.call_sid, changes);
    if (base.wants_reception || base.steps >= MAX_STEPS) await raiseReceptionAttempts(ctx, call, 1);
    return passthru(302);
  };

  if (changeDoctor) {
    // The next offer request plays the doctor menu instead of a token; the offer is cleared, so no key can book it.
    return toReceptionCheck({ ...base, ...offerColumns(null), offers_exhausted: false, ...choosingDoctor(session, true) });
  }
  if (call.digits === '1' && session.offers_exhausted) {
    return toReceptionCheck({ ...base, offers_exhausted: false, offer_date: null, offer_token: null });
  }
  if (call.digits === '1' && current && doc && !session.blocked) {
    const result = await ctx.deps.db.transaction((tx) =>
      bookSlot(tx, {
        business,
        doctor: doc,
        date: current.date,
        token: current.token,
        phone: session.caller_phone,
        channel: 'phone',
        language: session.language,
        callSid: session.call_sid,
        now: ctx.deps.now(),
      }),
    );
    if (result.ok) {
      await updateSession(ctx, session.call_sid, { ...base, appointment_id: result.appointment.id });
      // The confirmation SMS is recorded now, in the database, and sent only after this call has ended.
      await queueConfirmation(ctx, business.id, result.appointment.id);
      return passthru(200);
    }
    // Taken or no longer available: the offer step finds the next free token. Over the limit: reception.
    return toReceptionCheck({ ...base, ...(result.reason === 'phone_limit' ? { blocked: 'phone_limit' as const } : {}) });
  }
  if (call.digits === '2' && current && doc) {
    const next = await findNextOffer(ctx.deps.db, { business, doctor: doc, now: ctx.deps.now(), after: current });
    return toReceptionCheck({ ...base, ...offerColumns(next), offers_exhausted: !next });
  }
  return toReceptionCheck(base);
}

/**
 * Passthru: 200 → connect to reception (9 pressed, the caller can't book, they've gone round too long, the
 * call is already on its way to the reception, or the doctor or booking choice failed twice in a row); 302 →
 * back to the menu. Reception attempts are counted by the step before it, so a check that fails can't keep a
 * caller going round (F3). It records only a menu that its doctor or booking choice left unanswered, and never
 * counts a call that has a booking (F5).
 */
async function reception(ctx: RequestContext): Promise<Response> {
  const call = await loadCall(ctx);
  const { session } = call;
  const toReception =
    call.digits === '9' || session.wants_reception || session.steps >= MAX_STEPS || session.reception_attempts > 0 || (await unansweredMenusAtCheck(ctx, call));
  return passthru(toReception ? 200 : 302);
}

/**
 * Connect (dynamic URL): the reception number to dial, in E.164 form as the database keeps it. Only ever
 * the reception of the clinic whose ExoPhone was called, never another clinic's or a shared number. It is
 * reached two ways (docs/ARCHITECTURE.md):
 *
 * - from the reception check, during a call that has its state (9 pressed, the caller can't book, too many
 *   steps, or a prompt that couldn't be spoken): the call's own clinic, even if booking was switched off
 *   or the clinic deactivated since the call began, so a caller already in the menu reaches a person;
 * - from a Gather's URL-failure branch, when the greeting turned the call away (booking switched off, a
 *   hidden caller number) or failed before the call had its state: the clinic whose ExoPhone was called,
 *   found as the greeting finds it. A deactivated clinic's new calls are not served, and a number no
 *   clinic uses has no reception to reach.
 *
 * Without a number to give it answers 404, and Exotel tries the Fallback URL, then takes the "We didn't
 * dial anyone" branch. With the database or this function down it can't answer at all: a shared flow
 * can't put such a call through to the right clinic (docs/ARCHITECTURE.md). (Exotel's "CCM
 * Programmable Connect (Beta)" applet takes a different format: destination: [{ contact_uri }].)
 */
async function connect(ctx: RequestContext): Promise<Response> {
  const params = callParams(ctx.url);
  if (!CALL_SID.test(params.callSid)) throw notFound();
  const started = maybeOne(await ctx.deps.db.query(`SELECT 1 FROM call_sessions WHERE call_sid = $1`, [params.callSid]));
  let business: BookingBusiness | undefined;
  if (started) {
    business = (await loadCall(ctx, { allowDisabled: true })).business;
  } else {
    business = await clinicCalled(ctx, params.to);
    if (!business || business.deactivated_at) throw notFound();
  }
  if (!business.reception_phone) {
    console.warn(`[exotel] ${ctx.requestId} no reception number to put the caller through to, for clinic ${business.id}`);
    throw notFound();
  }
  if (!started) console.warn(`[exotel] ${ctx.requestId} put through to clinic ${business.id}'s reception without menu state (the greeting turned the call away or failed)`);
  return exotelJson({ destination: { numbers: [business.reception_phone] }, max_ringing_duration: 45 });
}

/**
 * Records a new booking's confirmation SMS as waiting for the end of the call. A failure here never
 * touches the booking or the caller's call: it is logged, and the read-back step (booked) records it
 * again, or else the scheduled check does. The call-end step records nothing: it only watches a
 * confirmation that is already waiting.
 */
async function queueConfirmation(ctx: RequestContext, businessId: string, appointmentId: string): Promise<void> {
  try {
    await queueBookingConfirmation(ctx.deps, businessId, appointmentId);
  } catch (error) {
    console.error(`[booking] ${ctx.requestId} the SMS confirmation for appointment ${appointmentId} could not be recorded yet:`, loggableError(error));
  }
}

/**
 * After the answer: watches for the end of the call, then sends the waiting confirmation (confirm.ts).
 * Nothing is deferred when no confirmation waits.
 */
async function watchAfterAnswer(ctx: RequestContext, call: Call, via: 'read_back' | 'call_end', signal: boolean): Promise<void> {
  // With booking SMS off no confirmation can be waiting, and the database may not have sms_messages yet.
  if (!ctx.deps.notify.bookingSms || !ctx.deps.notify.callStatus) return;
  const waiting = signal ? await noteCallEndSignal(ctx.deps, call.business.id, call.session.call_sid) : await waitingForCall(ctx.deps, call.business.id, call.session.call_sid);
  if (!waiting) return;
  ctx.defer(async () => {
    await watchCallEnd(ctx.deps, waiting.id, via, via === 'read_back' ? READ_BACK_WATCH_MS : CALL_END_WATCH_MS);
  });
}

/**
 * Gather: reads the booking back (it just plays; any key or none goes to the call-end step, then Hangup).
 * Without a booking it fails (404), and Exotel takes its URL-failure branch: on purpose once a call's
 * reception attempts are used up and the booking choice sent it here, away from the failing check (F3).
 */
async function booked(ctx: RequestContext): Promise<Response> {
  // Read back even when the clinic switched booking off, or was deactivated, after the booking was saved.
  const call = await loadCall(ctx, { allowDisabled: true });
  const appointment = await bookingOfCall(ctx, call);
  if (!appointment) {
    if (call.session.reception_attempts > MAX_RECEPTION_ATTEMPTS) {
      console.warn(`[exotel] ${ctx.requestId} reception attempts used up for a call to clinic ${call.business.id}; the read-back step fails so that Exotel's failure branch takes the call`);
    }
    throw notFound();
  }
  await queueConfirmation(ctx, call.business.id, appointment.id); // usually done already
  await watchAfterAnswer(ctx, call, 'read_back', false).catch((error) =>
    console.error(`[booking] ${ctx.requestId} the end of the call could not be watched from the read-back:`, loggableError(error)),
  );
  return readBack(ctx, call, appointment);
}

/**
 * The booking read back to the caller in the call's language: the token twice, its day and time, and the
 * SMS when one will follow. It just plays. Said by the read-back step, and by the token offer when the call
 * has already booked (offer()).
 */
async function readBack(ctx: RequestContext, call: Call, appointment: AppointmentRow): Promise<Response> {
  const tz = call.business.timezone;
  // The booking's doctor, named first, whether or not they are still active. If they can't be read, the caller
  // still hears their token, without the name (and is promised no SMS, whose text names the doctor).
  const doctor = await getDoctor(ctx.deps.db, call.business.id, appointment.doctor_id).catch((error) => {
    console.error(`[booking] ${ctx.requestId} the doctor of appointment ${appointment.id} couldn't be read for its read-back:`, loggableError(error));
    return undefined;
  });
  // The SMS is promised only when it will go: booking SMS switched on for every clinic, a mobile number, a
  // text that fits the approved template (not, for example, a clinic or doctor name in Kannada letters),
  // and this booking's own confirmation recorded as it was booked and still waiting for the end of the
  // call, with the clinic's switch still on (confirmationWillFollow). The clinic's switch as it is now
  // never makes a promise by itself: a booking marked skipped because its clinic was off when it was
  // booked gets none, even if the clinic has been switched on since. If this can't be read, nothing is
  // promised and the caller still hears their token.
  const smsConfig = ctx.deps.config.notify.bookingSms;
  let sms = promisesConfirmationSms(ctx.deps, call.session.caller_phone);
  if (sms && smsConfig) {
    const { token, appt_date, starts_at, ends_at } = appointment;
    sms = Boolean(doctor && confirmationSmsText(smsConfig, { token, appt_date, starts_at, ends_at, clinic: call.business.name, timezone: tz, doctor: doctor.name }));
    if (sms) {
      sms = await confirmationWillFollow(ctx.deps.db, call.business.id, appointment.id).catch((error) => {
        console.error(`[booking] ${ctx.requestId} whether a confirmation SMS waits for this booking couldn't be read, so no SMS is promised:`, loggableError(error));
        return false;
      });
    }
  }
  const prompt = (language: BookingLanguage) =>
    bookedPrompt(
      { date: appointment.appt_date, token: appointment.token, startsAt: appointment.starts_at, endsAt: appointment.ends_at },
      localDate(ctx.deps.now(), tz),
      tz,
      sms,
      language,
      doctor,
    );
  const { language } = call.session;
  if (language === 'en') return sayEnglish(ctx, call, prompt('en'), JUST_PLAY);
  const spoken = await speak(ctx.deps, call.business.id, prompt(language), language);
  if (spoken.ok) return gather({ audio_url: spoken.url }, JUST_PLAY);
  // The token is booked and this flow hangs up next, so the caller must still hear it: in English,
  // after saying plainly that their language isn't available.
  console.warn(`[voice] ${ctx.requestId} a ${language} read-back could not be spoken (${spoken.reason}); read back in English`);
  return gather({ text: promptText({ parts: [...speechFailedEnglish(language, 'read_back').parts, ...prompt('en').parts] }) }, JUST_PLAY);
}

/**
 * Passthru, made Async in the flow ("Make Passthru Async"), between the read-back and the Hangup: the call
 * flow has reached its end. That is a sign the call is ending, never proof, so it sends nothing itself:
 * it notes the time and watches Exotel's Call Details, and the confirmation goes once Exotel reports the
 * call over (confirm.ts). An async Passthru has one branch ("In response"), which goes to Hangup, and
 * Exotel doesn't wait for this answer. In the live test (2 Dec 2026) Exotel requested it even when the
 * caller hung up during the read-back; the read-back's watch and the scheduled check cover a call where
 * it doesn't come.
 */
async function callEnd(ctx: RequestContext): Promise<Response> {
  const call = await loadCall(ctx, { allowDisabled: true });
  if (call.session.appointment_id) {
    await watchAfterAnswer(ctx, call, 'call_end', true).catch((error) =>
      console.error(`[booking] ${ctx.requestId} the end of the call could not be watched from the call-end step:`, loggableError(error)),
    );
  }
  return passthru(200);
}

const handlers: Record<ExotelStep, (ctx: RequestContext) => Promise<Response>> = {
  menu,
  language,
  doctors,
  doctor,
  offer,
  choice,
  reception,
  connect,
  booked,
  'call-end': callEnd,
};

/** GET /api/exotel/:secret/:step */
export async function exotelStep(ctx: RequestContext, params: RouteParams): Promise<Response> {
  const secret = ctx.deps.config.booking.exotelWebhookSecret;
  if (!secret || !safeEqual(params.secret ?? '', secret)) throw notFound();
  const step = params.step as ExotelStep;
  if (!(EXOTEL_STEPS as readonly string[]).includes(step)) throw notFound();
  return handlers[step](ctx);
}
