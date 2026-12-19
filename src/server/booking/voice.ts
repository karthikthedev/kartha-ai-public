/**
 * The phone keypad menu's voices. Every prompt, in English, Kannada and Hindi, is spoken by Google's
 * voices and answered with an audio URL: English by en-IN-Wavenet-A at its own speed and pitch, Kannada
 * and Hindi by Kore. (A Programmable Gather answer can only ask Exotel's text-to-speech for English, so
 * that is English's fallback when Google can't answer in time, see exotel.ts.)
 *
 * 1. speechSegments() splits the prompt's sentences where the writing changes: Kannada and Devanagari
 *    go to the Kannada and Hindi voices, Latin letters to the English voice, so a name is read the way it
 *    is written. Inside a Kannada or Hindi prompt, a name in Latin letters is read by the name voice
 *    (Kore's English), as before.
 * 2. speak() looks the whole prompt up in voice_audio by its key. If it isn't there, it sends only the
 *    sentences never spoken before to Google, all at once, keeps each one, and keeps the joined prompt.
 * 3. Exotel fetches the joined WAV from GET /api/voice/<key>.wav (voiceAudio below).
 *
 * Keys are keyed hashes (HMAC) of the clinic, the way a sentence is spoken (voice, and for English the
 * language, speed, pitch and SSML version) and the words: a URL carries no secret and no phone number,
 * can't be worked out from the words, and a changed voice setting never serves the old audio. Nothing
 * here decides what a prompt says: prompts.ts does, from the database.
 */
import { BOOKING_LANGUAGES, CALL_RETRIES, type BookingLanguage } from '../../shared/domain.ts';
import type { AppDeps, RequestContext } from '../context.ts';
import { maybeOne } from '../db/client.ts';
import { HttpError, json, type RouteParams } from '../http.ts';
import type { Scope } from '../scope.ts';
import { keyedHash } from '../security.ts';
import { SSML_VERSION, takesStyle, type SpeechStyle } from '../speech/google.ts';
import { joinWav } from '../speech/wav.ts';
import { getBookingBusiness } from './book.ts';
import { retrySentence, speechFailedPrompt, welcomePrompt, type Prompt } from './prompts.ts';

/**
 * How long Google may take for one prompt's new sentences. Exotel waits 5 seconds for a Gather URL, and
 * the step's database queries come first; a slower answer gets the apology instead (exotel.ts).
 */
export const SPEECH_TIMEOUT_MS = 3000;
/** Audio unused for this long is deleted (a token's offer is only heard on its day or the day before). */
export const VOICE_AUDIO_KEEP_DAYS = 7;
/** last_used_at is refreshed at most this often, so a prompt heard all day costs one write a day. */
const TOUCH_AFTER_MS = 86_400_000;
/** Part of every key: a change of audio format must never serve an old file under the same URL. */
const AUDIO_FORMAT = 'wav-8000-16-mono';
/** The silence between two sentences of an English prompt (Kannada and Hindi keep joinWav's shorter one). */
export const ENGLISH_PAUSE_SECONDS = 0.3;

type VoiceDeps = Pick<AppDeps, 'db' | 'config' | 'speech' | 'now'>;
export type Segment = { language: BookingLanguage; text: string };
export type Spoken = { ok: true; url: string; key: string; cached: boolean } | { ok: false; reason: string };

/** The languages the greeting offers: all three once Google's voices are set up, otherwise English only. */
export function menuLanguages(deps: Pick<AppDeps, 'config' | 'speech'>): readonly BookingLanguage[] {
  return deps.config.booking.voice && deps.speech ? BOOKING_LANGUAGES : ['en'];
}

/** The language whose voice reads a character, or null for digits, spaces and punctuation. */
function scriptOf(char: string): BookingLanguage | null {
  const code = char.codePointAt(0)!;
  if (code >= 0x0c80 && code <= 0x0cff) return 'kn';
  if (code >= 0x0900 && code <= 0x097f) return 'hi';
  return /\p{Script=Latin}/u.test(char) ? 'en' : null;
}

/**
 * The pieces a prompt is spoken in, each by one voice: every sentence on its own (so shared sentences
 * are made once), and split again where its letters change script. Digits, spaces and punctuation stay
 * with the letters before them; a sentence without letters is read in the prompt's language.
 */
export function speechSegments(prompt: Prompt, language: BookingLanguage): Segment[] {
  const segments: Segment[] = [];
  for (const part of prompt.parts) {
    let current = null as Segment | null;
    let lead = '';
    for (const char of part) {
      const script = scriptOf(char);
      if (script === null || script === current?.language) {
        if (current) current.text += char;
        else lead += char;
        continue;
      }
      if (current) segments.push(current);
      current = { language: script, text: lead + char };
      lead = '';
    }
    segments.push(current ?? { language, text: lead });
  }
  return segments.map((s) => ({ ...s, text: s.text.trim() })).filter((s) => /[\p{L}\p{N}]/u.test(s.text));
}

const reasonOf = (error: unknown) => (error instanceof Error && /^[a-z][a-z0-9_]{0,40}$/.test(error.message) ? error.message : 'error');

/**
 * The audio URL for `prompt` spoken in `language`, made with Google's voices for clinic `businessId`.
 * Two options never call Google: `cachedOnly` needs the whole prompt made already (the apology that has
 * to play while Google is failing); `keptSentencesOnly` may join sentences already made into a new
 * prompt (a menu's repeat). Never throws: a failure comes back as a short reason code for the logs.
 */
export async function speak(
  deps: VoiceDeps,
  businessId: string,
  prompt: Prompt,
  language: BookingLanguage,
  options: { cachedOnly?: boolean; keptSentencesOnly?: boolean } = {},
): Promise<Spoken> {
  const voice = deps.config.booking.voice;
  const speech = deps.speech;
  if (!voice || !speech) return { ok: false, reason: 'not_configured' };
  const segments = speechSegments(prompt, language).map((s) => {
    // English prompts take the English voice and its speed and pitch; a name in Latin letters inside a
    // Kannada or Hindi prompt takes the name voice, unstyled, exactly as before.
    const name = s.language === 'en' && language !== 'en' ? voice.nameVoice : voice.voices[s.language];
    const style: SpeechStyle | undefined = s.language === 'en' && language === 'en' && takesStyle(name) ? voice.english : undefined;
    // How the sentence is spoken, for its key: the voice name (which carries the language), and for English
    // its language, speed, pitch and SSML version. Kannada and Hindi keys are as they were, so their audio stays.
    const spokenAs = style ? `${name}\u0000en\u0000rate=${style.speakingRate}\u0000pitch=${style.pitch}\u0000${SSML_VERSION}` : name;
    return { ...s, voice: name, style, spokenAs };
  });
  if (!segments.length) return { ok: false, reason: 'empty' };
  const secret = deps.config.hashSecret;
  const keys = segments.map((s) => keyedHash(secret, 'voice-audio', `${AUDIO_FORMAT}\u0000${businessId}\u0000${s.spokenAs}\u0000${s.text}`));
  // An English prompt is joined with a longer pause, which is part of its key.
  const pause = language === 'en' ? ENGLISH_PAUSE_SECONDS : undefined;
  const key = keys.length === 1 ? keys[0] : keyedHash(secret, 'voice-prompt', `${businessId}\u0000${keys.join(',')}${pause ? `\u0000pause=${pause}` : ''}`);
  const now = deps.now();
  const stale = new Date(now.getTime() - TOUCH_AFTER_MS);
  const spoken = (cached: boolean): Spoken => ({ ok: true, url: `${voice.publicUrl}/api/voice/${key}.wav`, key, cached });
  try {
    const found = maybeOne(await deps.db.query<{ last_used_at: Date }>(`SELECT last_used_at FROM voice_audio WHERE key = $1`, [key]));
    if (found) {
      if (found.last_used_at < stale) await deps.db.query(`UPDATE voice_audio SET last_used_at = $2 WHERE key = $1`, [key, now]);
      return spoken(true);
    }
    if (options.cachedOnly) return { ok: false, reason: 'not_ready' };

    const wanted = [...new Set(keys)];
    const kept = new Map(
      (await deps.db.query<{ key: string; audio: Uint8Array }>(`SELECT key, audio FROM voice_audio WHERE key = ANY($1)`, [wanted])).rows.map((r) => [r.key, new Uint8Array(r.audio)]),
    );
    if (options.keptSentencesOnly && kept.size < wanted.length) return { ok: false, reason: 'not_ready' };
    // All new sentences at once; the first failure stops the rest.
    const stop = new AbortController();
    const signal = AbortSignal.any([AbortSignal.timeout(SPEECH_TIMEOUT_MS), stop.signal]);
    const made = new Map<string, Uint8Array>();
    await Promise.all(
      wanted
        .filter((k) => !kept.has(k))
        .map(async (k) => {
          const segment = segments[keys.indexOf(k)];
          try {
            made.set(k, await speech.synthesize(segment.text, segment.voice, signal, segment.style));
          } catch (error) {
            stop.abort();
            throw error;
          }
        }),
    );
    const rows: [string, Uint8Array][] = [...made];
    if (keys.length > 1) rows.push([key, joinWav(keys.map((k) => kept.get(k) ?? made.get(k)!), pause)]);
    const params: unknown[] = [businessId, now];
    const values = rows.map(([k, audio]) => {
      params.push(k, Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength));
      return `($${params.length - 1}, $1, $${params.length}, $2, $2)`;
    });
    await deps.db.query(`INSERT INTO voice_audio (key, business_id, audio, created_at, last_used_at) VALUES ${values.join(', ')} ON CONFLICT (key) DO NOTHING`, params);
    const reused = [...kept.keys()];
    if (reused.length) await deps.db.query(`UPDATE voice_audio SET last_used_at = $2 WHERE key = ANY($1) AND last_used_at < $3`, [reused, now, stale]);
    return spoken(false);
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  }
}

/**
 * Run after a caller chooses their language: gets ready what must play without a new request to Google
 * later on the call: the "sorry" sentences a repeated menu starts with, and for Kannada and Hindi the
 * apology for a failed prompt (English falls back to Exotel's text-to-speech instead).
 */
export async function prepareLanguage(deps: VoiceDeps, businessId: string, language: BookingLanguage): Promise<void> {
  const ready: [string, Prompt][] = [
    ...(language === 'en' ? [] : [['apology', speechFailedPrompt(language)] as [string, Prompt]]),
    ...CALL_RETRIES.map((reason): [string, Prompt] => [reason, { parts: [retrySentence(language, reason)] }]),
  ];
  for (const [name, prompt] of ready) {
    const result = await speak(deps, businessId, prompt, language);
    if (!result.ok) console.warn(`[voice] the ${language} ${name} could not be prepared (${result.reason})`);
  }
}

/** Deletes audio nobody has heard for VOICE_AUDIO_KEEP_DAYS. */
export async function forgetOldVoiceAudio(deps: Pick<AppDeps, 'db' | 'now'>): Promise<void> {
  await deps.db.query(`DELETE FROM voice_audio WHERE last_used_at < $1`, [new Date(deps.now().getTime() - VOICE_AUDIO_KEEP_DAYS * 86_400_000)]);
}

const AUDIO_FILE = /^([0-9a-f]{64})\.wav$/;

/**
 * GET or HEAD /api/voice/:file — the audio Exotel plays. Public, like any file Exotel fetches: the key
 * (an unguessable HMAC) is the only way to find one. A key's audio never changes, so it may be cached.
 */
export async function voiceAudio(ctx: RequestContext, params: RouteParams): Promise<Response> {
  const key = AUDIO_FILE.exec(params.file ?? '')?.[1];
  const row = key ? maybeOne(await ctx.deps.db.query<{ audio: Uint8Array }>(`SELECT audio FROM voice_audio WHERE key = $1`, [key])) : undefined;
  if (!row) throw new HttpError(404, 'not_found', 'Not found.');
  const audio = new Uint8Array(row.audio);
  return new Response(ctx.req.method === 'HEAD' ? null : audio, {
    headers: {
      'Content-Type': 'audio/wav',
      'Content-Length': String(audio.byteLength),
      'Cache-Control': 'public, max-age=604800, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * POST /api/admin/clinics/:businessId/voice-check — Kartha admins only. Makes (or finds) the clinic's
 * greeting, which uses all three voices (English in the English voice's speed and pitch), an English menu
 * sentence, and the Kannada and Hindi apologies, and says how each went, with the URL Exotel would fetch
 * and the voice settings in use. This checks the Google key and the audio URLs in production without a
 * phone call, and gets these prompts ready before the first caller.
 */
export async function voiceCheck(ctx: RequestContext, _params: RouteParams, scope: Scope): Promise<Response> {
  const { booking } = ctx.deps.config;
  if (!booking.voice || !ctx.deps.speech) return json({ configured: false, missing: booking.voiceMissing, languages: menuLanguages(ctx.deps) });
  const business = await getBookingBusiness(ctx.deps.db, scope.businessId);
  if (!business) throw new HttpError(404, 'not_found', 'Clinic not found.');
  const checks: [name: string, prompt: Prompt, language: BookingLanguage][] = [
    ['greeting', welcomePrompt(business.name, BOOKING_LANGUAGES), 'en'],
    ['english_retry', { parts: [retrySentence('en', 'no_key')] }, 'en'],
    ['speech_failed_kn', speechFailedPrompt('kn'), 'kn'],
    ['speech_failed_hi', speechFailedPrompt('hi'), 'hi'],
  ];
  const results = [];
  for (const [name, prompt, language] of checks) {
    const started = Date.now();
    const result = await speak(ctx.deps, business.id, prompt, language);
    results.push({ prompt: name, milliseconds: Date.now() - started, ...(result.ok ? { ok: true, cached: result.cached, url: result.url } : { ok: false, reason: result.reason }) });
  }
  return json({ configured: true, languages: menuLanguages(ctx.deps), voices: booking.voice.voices, nameVoice: booking.voice.nameVoice, english: englishVoice(booking.voice), results });
}

/**
 * The English voice as it is used: its name, language, and the speed and pitch it is given (null when the
 * voice can't take them, such as a Chirp 3: HD voice). Names of voices only: nothing secret.
 */
export function englishVoice(voice: NonNullable<AppDeps['config']['booking']['voice']>) {
  const name = voice.voices.en;
  const styled = takesStyle(name);
  return { voice: name, languageCode: name.slice(0, 5), speakingRate: styled ? voice.english.speakingRate : null, pitch: styled ? voice.english.pitch : null };
}
