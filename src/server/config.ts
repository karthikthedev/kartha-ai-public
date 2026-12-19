import { site } from '../config/site.ts';
import { BOOKING_LANGUAGES, SMS_PROVIDERS, type BookingLanguage, type SmsProvider } from '../shared/domain.ts';
import {
  DEFAULT_EFFORT,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_MODEL,
  EFFORT_LEVELS,
  isSupportedGeminiModel,
  isSupportedModel,
  SUPPORTED_GEMINI_MODELS,
  SUPPORTED_MODELS,
  type Effort,
} from './ai/models.ts';
import { readDatabaseUrl, UNREADABLE_DATABASE_URL } from './db/target.ts';
import { copiedTextProblem, DLT_TAG_MAX_CHARS, DLT_WHITELIST_TAGS, parseDltTemplate, type DltTag } from './notify/dlt.ts';

/** Which AI service answers customers (AI_PROVIDER). */
export const AI_PROVIDERS = ['mock', 'gemini', 'kie', 'anthropic'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

/**
 * What is actually answering: the provider when it has its key ('claude' is Anthropic's API directly),
 * or 'not_configured' when the selected provider's key is missing.
 */
export type AiMode = 'claude' | 'gemini' | 'kie' | 'mock' | 'not_configured';

/** KIE.ai's Anthropic-compatible endpoint (docs.kie.ai, Claude Code integration guide). */
export const DEFAULT_KIE_BASE_URL = 'https://api.kie.ai/anthropic';

export type AiConfig = {
  mode: AiMode;
  provider: AiProvider;
  /** The selected provider's key. Server-side only. */
  apiKey: string | null;
  /** The selected provider's model ID. */
  model: string;
  /** Thinking effort for Claude models (direct or through KIE.ai). */
  effort: Effort;
  /** KIE.ai only: the API base URL. */
  baseUrl: string | null;
  /** When not configured: the name of the missing variable (never a value). */
  missing: string | null;
};

/** Exotel's API hosts: Singapore (the default) and Mumbai. */
export const EXOTEL_SUBDOMAINS = ['api.exotel.com', 'api.in.exotel.com'] as const;
/** The OTP text to register on the DLT portal (with {#var#} for the code). {code} is replaced by the code. */
export const DEFAULT_OTP_MESSAGE = '{code} is your Kartha verification code. It expires in 10 minutes. Do not share it with anyone.';
/**
 * The booking confirmation SMS, five variables: the primary text proposed for DLT approval, with a purpose
 * tag in place of each {name} (taggedBookingTemplate; justification in docs/INTEGRATIONS.md). The
 * approved text goes in EXOTEL_DLT_BOOKING_TEMPLATE_TEXT, and booking SMS stays off unless the text sent
 * follows it. With no approved text set (the local mock), this is the text.
 */
export const DEFAULT_BOOKING_SMS_MESSAGE = 'Token {token} with {doctor} at {clinic} is booked for {date}, {time}. Please come 10 minutes early. -Kartha';
/** The three-variable fallback, if the operator refuses five: doctor and clinic, and date and time, each in one variable. */
export const THREE_VARIABLE_BOOKING_SMS_MESSAGE = 'Your appointment ({doctor_clinic}) is confirmed for ({date_time}). Token {token}. Please arrive 10 minutes early. -Kartha';
/**
 * The booking confirmation the operator approved for Kartha (on DLT, header KARTHX; wording given by the
 * owner on 1 Dec 2026), with its four variables in order: the clinic's
 * name and the doctor's ({#alphanumeric#}; %s in Exotel's copy), the token ({#numeric#}; %d), and the date
 * and time ({#alphanumeric#}; %s). It goes when EXOTEL_DLT_BOOKING_TEMPLATE_TEXT is that template. The fixed
 * text always comes from the setting, so a line break the approved text has where this wording has a space
 * stays in the SMS (builtInBookingSms).
 */
export const APPROVED_BOOKING_SMS_MESSAGE =
  'KARTHA AI: We are pleased to confirm your appointment at {clinic} with {doctor}. Your Token Number is {token}. Appointment Date & Time: {date_time}. -Making Every Visit Count.';
/**
 * The built-in texts, in order of preference: the approved confirmation, then Kartha's two proposals. The app
 * sends whichever the approved template matches.
 */
export const BOOKING_SMS_MESSAGES = [APPROVED_BOOKING_SMS_MESSAGE, DEFAULT_BOOKING_SMS_MESSAGE, THREE_VARIABLE_BOOKING_SMS_MESSAGE] as const;
/** What a booking SMS can say: doctor_clinic is "<doctor> at <clinic>", date_time is "<date>, <time>". */
export const BOOKING_SMS_FIELDS = ['token', 'doctor', 'clinic', 'date', 'time', 'doctor_clinic', 'date_time'] as const;
export type BookingSmsField = (typeof BOOKING_SMS_FIELDS)[number];
/**
 * The longest text a field can put in the SMS: a token is at most 500 (MAX_TOKEN), a date reads like
 * "Wed 30 Sep" and a time like "11:45 AM-12:00 PM". Names have no length of their own: they are cut to
 * their variable's limit (DLT_TAG_MAX_CHARS).
 */
export const BOOKING_SMS_FIELD_CHARS: Record<BookingSmsField, number | null> = { token: 3, date: 10, time: 17, date_time: 29, doctor: null, clinic: null, doctor_clinic: null };

/** The DLT template proposed for a text: #numeric# for the token, #alphanumeric# for the rest (TRAI, 18 Nov 2025). */
export const taggedBookingTemplate = (message: string) => message.replace(/\{([a-z_]+)\}/g, (_, field: string) => (field === 'token' ? '{#numeric#}' : '{#alphanumeric#}'));

/**
 * The DLT category the booking template is approved in, and the SmsType Exotel's Send SMS API takes for
 * it ("transactional (OTP/Service Implicit), transactional_opt_in (Service Explicit), or promotional").
 * Never promotional. Until the operator confirms the category in writing, it stays unset and booking SMS off.
 */
export const BOOKING_SMS_CATEGORIES = { transactional: 'transactional', service_implicit: 'transactional', service_explicit: 'transactional_opt_in' } as const;
export type BookingSmsCategory = keyof typeof BOOKING_SMS_CATEGORIES;
export type ExotelSmsType = (typeof BOOKING_SMS_CATEGORIES)[BookingSmsCategory];

/** Transactional email through Resend (password reset links and account notices). */
export type EmailConfig = {
  provider: 'resend';
  apiKey: string;
  /** Sender, e.g. "Kartha <no-reply@notify.kartha.example>", on a domain verified in Resend. */
  from: string;
  /** Where replies go: the business inbox. */
  replyTo: string;
  /** Base URL for links in emails, e.g. https://kartha.example. Never taken from a request. */
  appUrl: string;
};

/** SMS codes through Exotel, under India's DLT rules. */
export type SmsConfig = {
  provider: 'exotel';
  accountSid: string;
  apiKey: string;
  apiToken: string;
  subdomain: (typeof EXOTEL_SUBDOMAINS)[number];
  /** The DLT-approved sender ID (header). */
  from: string;
  dltEntityId: string;
  dltTemplateId: string;
  /** The SMS text exactly as approved on the DLT portal, with {code} where the code goes. */
  otpMessage: string;
};

/** The Exotel account fields every SMS needs (shared by verification codes and booking confirmations). */
export type ExotelSmsAccount = Pick<SmsConfig, 'accountSid' | 'apiKey' | 'apiToken' | 'subdomain' | 'from' | 'dltEntityId'>;

/**
 * Who sends booking SMS (BOOKING_SMS_PROVIDER): Exotel (the default), or the offline mock, which sends
 * nothing and only logs and records the text. The mock is for local development: it is refused when
 * APP_URL is an https:// site, so a deployed site can never pretend to send SMS.
 */
export const BOOKING_SMS_PROVIDERS = SMS_PROVIDERS;
export type BookingSmsProvider = SmsProvider;

/** Running inside Netlify's function runtime (deployed, or emulated by `astro dev`), not `npm run dev`'s plain Node API. */
const onNetlifyRuntime = () => (globalThis as { Netlify?: unknown }).Netlify !== undefined;

/**
 * Booking confirmations by SMS through Exotel: the same account and sender, a separate DLT template.
 * With the mock provider the Exotel account fields are placeholders and never used.
 */
export type BookingSmsConfig = ExotelSmsAccount & {
  provider: BookingSmsProvider;
  /**
   * The site address Exotel posts delivery reports to (`<base>/api/sms/status/<id>/<signature>`): APP_URL
   * when it is an https:// site, otherwise null and no StatusCallback is sent (Exotel can't reach localhost).
   */
  statusCallbackBase: string | null;
  dltTemplateId: string;
  /** The approved template, exactly as the DLT portal shows it, tags included. */
  template: string;
  /** The text sent: the approved template with fields ({token}, {doctor}, …) in place of its variables. */
  message: string;
  /** The template's approved DLT category, and the SmsType that goes to Exotel for it. */
  category: BookingSmsCategory;
  smsType: ExotelSmsType;
  /**
   * How Kartha learns that a caller's call has ended, which every confirmation waits for
   * (BOOKING_SMS_CALL_STATUS): `exotel`, Exotel's Call Details with this account's API key (always, when
   * SMS really goes); `mock`, the offline stand-in, only with the mock provider. With the mock provider
   * and `exotel`, the account fields are the real ones, for a local test call; the mock still sends no SMS.
   */
  callStatus: BookingSmsCallStatus;
};

/** BOOKING_SMS_CALL_STATUS: how a confirmation learns that its call has ended. */
export const BOOKING_SMS_CALL_STATUSES = ['exotel', 'mock'] as const;
export type BookingSmsCallStatus = (typeof BOOKING_SMS_CALL_STATUSES)[number];

export type NotifyConfig = {
  /** Null until every email variable is set; the email-based features are off until then. */
  email: EmailConfig | null;
  /** Null until every SMS variable is set; the SMS-based features are off until then. */
  sms: SmsConfig | null;
  /**
   * Null unless booking SMS is switched on (BOOKING_SMS_ENABLED=true) and every setting it needs is
   * present and valid: no booking SMS until then.
   */
  bookingSms: BookingSmsConfig | null;
  /** The booking SMS switch, BOOKING_SMS_ENABLED. Off unless it is true. */
  bookingSmsEnabled: boolean;
  /** Every booking SMS setting is present and valid (switched on or not). */
  bookingSmsConfigured: boolean;
  /** Names of the variables each channel still needs (never values). */
  missing: { email: string[]; sms: string[]; bookingSms: string[] };
  /** Booking SMS settings that are set but wrong: the variable and what is wrong, never its value. */
  problems: { bookingSms: string[] };
  /** Maximum SMS codes sent per day across all owners (a cost ceiling). */
  smsDailyLimit: number;
};

/**
 * The Google voices the keypad menu speaks with. English: en-IN-Wavenet-A, a female Indian English voice
 * (a calm, professional receptionist), a little slower and lower than its default (DEFAULT_ENGLISH_SPEECH).
 * Kannada and Hindi: Kore (Chirp 3: HD).
 */
export const DEFAULT_GOOGLE_TTS_VOICES: Record<BookingLanguage, string> = {
  en: 'en-IN-Wavenet-A',
  kn: 'kn-IN-Chirp3-HD-Kore',
  hi: 'hi-IN-Chirp3-HD-Kore',
};
/**
 * Reads names written in Latin letters inside Kannada and Hindi prompts: Kore's English voice, so a name
 * sounds like the same person as the Kannada or Hindi around it.
 */
export const DEFAULT_GOOGLE_TTS_NAME_VOICE = 'en-IN-Chirp3-HD-Kore';
/** How the English voice speaks: Google's speakingRate (1 is normal speed) and pitch (in semitones). */
export const DEFAULT_ENGLISH_SPEECH = { speakingRate: 0.92, pitch: -1 } as const;

/** Every prompt on the keypad menu, spoken through Google Cloud Text-to-Speech. */
export type VoiceConfig = {
  provider: 'google';
  /** A Google Cloud API key, restricted to the Cloud Text-to-Speech API. Server-side only. */
  apiKey: string;
  /** The voice for each language's prompts; `en` also speaks the greeting's English. */
  voices: Record<BookingLanguage, string>;
  /** Reads names in Latin letters inside Kannada and Hindi prompts. */
  nameVoice: string;
  /** The English voice's speed (speakingRate) and pitch (semitones). */
  english: { speakingRate: number; pitch: number };
  /** Where Exotel fetches the audio: APP_URL, e.g. https://kartha.example. Never taken from a request. */
  publicUrl: string;
};

/** The phone keypad booking menu (Exotel calls our URLs during each call). */
export type BookingConfig = {
  /** Secret path segment in the URLs given to Exotel. Null: the keypad menu URLs answer 404. */
  exotelWebhookSecret: string | null;
  /** Null until GOOGLE_TTS_API_KEY and APP_URL are set; until then the menu offers English only. */
  voice: VoiceConfig | null;
  /** Names of the variables spoken Kannada and Hindi still need (never values). */
  voiceMissing: string[];
};

export type AppConfig = {
  databaseUrl: string;
  databasePoolMax: number;
  /** Secret key for hashing IP addresses and emails in throttling tables. */
  hashSecret: string;
  /** Invite code required to create an owner account. Sign-up is closed when unset. */
  ownerSignupCode: string | null;
  ai: AiConfig;
  /** Maximum customer messages per business per day (an AI cost ceiling). */
  chatDailyLimitPerBusiness: number;
  /** Email and SMS for account recovery; SMS for booking confirmations. */
  notify: NotifyConfig;
  booking: BookingConfig;
};

export type ConfigResult = { ok: true; config: AppConfig } | { ok: false; problems: string[] };

export type EnvGetter = (name: string) => string | undefined;

/** Reads a variable from the Netlify runtime when present, otherwise from process.env. */
export const readEnv: EnvGetter = (name) => {
  const netlify = (globalThis as { Netlify?: { env: { get(key: string): string | undefined } } }).Netlify;
  const value = netlify?.env.get(name) ?? process.env[name];
  return value === undefined || value.trim() === '' ? undefined : value.trim();
};

/**
 * Validates the environment. Problems name the variable and what is wrong, never its value,
 * so they are safe to log and to show on the health endpoint.
 */
export function loadConfig(env: EnvGetter = readEnv): ConfigResult {
  const problems: string[] = [];

  const databaseUrl = env('DATABASE_URL');
  if (!databaseUrl) problems.push('DATABASE_URL is not set.');
  else if (!/^postgres(ql)?:\/\//.test(databaseUrl)) problems.push('DATABASE_URL must be a postgres:// connection string.');
  else if (!readDatabaseUrl(databaseUrl)) problems.push(UNREADABLE_DATABASE_URL);

  const databasePoolMax = intVar(env, 'DATABASE_POOL_MAX', 1, { min: 1, max: 20 }, problems);

  const hashSecret = env('KARTHA_HASH_SECRET');
  if (!hashSecret) problems.push('KARTHA_HASH_SECRET is not set (generate one with `npm run secret`).');
  else if (hashSecret.length < 32) problems.push('KARTHA_HASH_SECRET must be at least 32 characters.');

  const ownerSignupCode = env('OWNER_SIGNUP_CODE') ?? null;
  if (ownerSignupCode && ownerSignupCode.length < 12) problems.push('OWNER_SIGNUP_CODE must be at least 12 characters (or unset to close sign-up).');

  const ai = loadAiConfig(env, problems);

  const chatDailyLimitPerBusiness = intVar(env, 'CHAT_DAILY_LIMIT_PER_BUSINESS', 500, { min: 1, max: 100_000 }, problems);

  const notify = loadNotifyConfig(env, problems);
  const booking = loadBookingConfig(env, problems);

  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    config: {
      databaseUrl: databaseUrl!,
      databasePoolMax,
      hashSecret: hashSecret!,
      ownerSignupCode,
      ai,
      chatDailyLimitPerBusiness,
      notify,
      booking,
    },
  };
}

/**
 * The keypad booking settings. All are optional: without the secret the Exotel URLs answer 404, and
 * without the Google key (and APP_URL, the address Exotel fetches the audio from) the menu offers
 * English only, spoken by Exotel's text-to-speech. With them, every prompt in all three languages is
 * spoken by Google's voices.
 */
export function loadBookingConfig(env: EnvGetter, problems: string[]): BookingConfig {
  const secret = env('EXOTEL_WEBHOOK_SECRET') ?? null;
  if (secret && !/^[A-Za-z0-9_-]{32,128}$/.test(secret)) problems.push('EXOTEL_WEBHOOK_SECRET must be 32 to 128 letters, digits, - or _ (generate one with `npm run secret`).');

  const apiKey = env('GOOGLE_TTS_API_KEY');
  if (apiKey && !/^[A-Za-z0-9_-]{20,200}$/.test(apiKey)) problems.push('GOOGLE_TTS_API_KEY must be a Google Cloud API key (letters, digits, - and _ only).');
  const voices = {} as Record<BookingLanguage, string>;
  for (const language of BOOKING_LANGUAGES) {
    const name = `GOOGLE_TTS_VOICE_${language.toUpperCase()}`;
    voices[language] = env(name) ?? DEFAULT_GOOGLE_TTS_VOICES[language];
    if (!new RegExp(`^${language}-IN-[A-Za-z0-9-]{1,40}$`).test(voices[language])) {
      problems.push(`${name} must be a Google voice for ${language}-IN, e.g. ${DEFAULT_GOOGLE_TTS_VOICES[language]}.`);
    }
  }
  const nameVoice = env('GOOGLE_TTS_VOICE_NAMES') ?? DEFAULT_GOOGLE_TTS_NAME_VOICE;
  if (!/^en-IN-[A-Za-z0-9-]{1,40}$/.test(nameVoice)) problems.push(`GOOGLE_TTS_VOICE_NAMES must be a Google voice for en-IN, e.g. ${DEFAULT_GOOGLE_TTS_NAME_VOICE}.`);
  // Google's ranges: speakingRate 0.25 to 4 (1 is normal), pitch -20 to 20 semitones.
  const english = {
    speakingRate: numberVar(env, 'GOOGLE_TTS_RATE_EN', DEFAULT_ENGLISH_SPEECH.speakingRate, { min: 0.25, max: 4 }, problems),
    pitch: numberVar(env, 'GOOGLE_TTS_PITCH_EN', DEFAULT_ENGLISH_SPEECH.pitch, { min: -20, max: 20 }, problems),
  };
  // APP_URL is also an email setting; loadNotifyConfig reports it when it is malformed.
  const appUrl = env('APP_URL')?.replace(/\/+$/, '');
  const voiceVars = { GOOGLE_TTS_API_KEY: apiKey, APP_URL: appUrl && APP_URL.test(appUrl) ? appUrl : undefined };
  const voiceMissing = Object.keys(voiceVars).filter((name) => !voiceVars[name as keyof typeof voiceVars]);
  return {
    exotelWebhookSecret: secret,
    voice: voiceMissing.length ? null : { provider: 'google', apiKey: apiKey!, voices, nameVoice, english, publicUrl: voiceVars.APP_URL! },
    voiceMissing,
  };
}

const APP_URL = /^(https:\/\/[a-z0-9.-]+\.[a-z]{2,}|http:\/\/(localhost|127\.0\.0\.1))(:\d{1,5})?$/i;
const SENDER = /^(?:[^<>"\r\n]{1,100} <[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}>|[^\s@<>]+@[^\s@<>]+\.[a-z]{2,})$/i;

/**
 * Email (Resend) and SMS (Exotel) settings for account recovery, and SMS (Exotel) settings for booking
 * confirmations. Each channel switches on only when
 * all of its variables are set; until then the features that need it answer "not available". A
 * missing variable is not a startup problem, but a malformed one is, except for booking SMS
 * (loadBookingSmsSettings), which also has its own switch. Kartha sends no WhatsApp messages
 * (discontinued on 31 Oct 2026), so no WHATSAPP_* variable is read: one left in an environment does nothing.
 */
export function loadNotifyConfig(env: EnvGetter, problems: string[]): NotifyConfig {
  const appUrl = env('APP_URL')?.replace(/\/+$/, '');
  if (appUrl && !APP_URL.test(appUrl)) problems.push('APP_URL must be the site address, e.g. https://kartha.example (http:// only for localhost).');
  const from = env('EMAIL_FROM');
  if (from && !SENDER.test(from)) problems.push('EMAIL_FROM must be an address such as "Kartha <no-reply@notify.kartha.example>".');
  const emailVars = { RESEND_API_KEY: env('RESEND_API_KEY'), EMAIL_FROM: from, APP_URL: appUrl };
  const emailMissing = Object.keys(emailVars).filter((name) => !emailVars[name as keyof typeof emailVars]);

  const subdomain = env('EXOTEL_SUBDOMAIN') ?? EXOTEL_SUBDOMAINS[0];
  if (!(EXOTEL_SUBDOMAINS as readonly string[]).includes(subdomain)) problems.push(`EXOTEL_SUBDOMAIN must be one of: ${EXOTEL_SUBDOMAINS.join(', ')}.`);
  const otpMessage = env('EXOTEL_OTP_MESSAGE') ?? DEFAULT_OTP_MESSAGE;
  if (otpMessage.split('{code}').length !== 2) problems.push('EXOTEL_OTP_MESSAGE must contain {code} exactly once.');
  const smsVars = {
    EXOTEL_ACCOUNT_SID: env('EXOTEL_ACCOUNT_SID'),
    EXOTEL_API_KEY: env('EXOTEL_API_KEY'),
    EXOTEL_API_TOKEN: env('EXOTEL_API_TOKEN'),
    EXOTEL_SMS_FROM: env('EXOTEL_SMS_FROM'),
    EXOTEL_DLT_ENTITY_ID: env('EXOTEL_DLT_ENTITY_ID'),
    EXOTEL_DLT_OTP_TEMPLATE_ID: env('EXOTEL_DLT_OTP_TEMPLATE_ID'),
  };
  const smsMissing = Object.keys(smsVars).filter((name) => !smsVars[name as keyof typeof smsVars]);

  const bookingSms = loadBookingSmsSettings(env);

  return {
    email: emailMissing.length
      ? null
      : { provider: 'resend', apiKey: emailVars.RESEND_API_KEY!, from: from!, replyTo: site.email, appUrl: appUrl! },
    sms: smsMissing.length
      ? null
      : {
          provider: 'exotel',
          accountSid: smsVars.EXOTEL_ACCOUNT_SID!,
          apiKey: smsVars.EXOTEL_API_KEY!,
          apiToken: smsVars.EXOTEL_API_TOKEN!,
          subdomain: subdomain as SmsConfig['subdomain'],
          from: smsVars.EXOTEL_SMS_FROM!,
          dltEntityId: smsVars.EXOTEL_DLT_ENTITY_ID!,
          dltTemplateId: smsVars.EXOTEL_DLT_OTP_TEMPLATE_ID!,
          otpMessage,
        },
    bookingSms: bookingSms.enabled ? bookingSms.config : null,
    bookingSmsEnabled: bookingSms.enabled,
    bookingSmsConfigured: Boolean(bookingSms.config),
    missing: { email: emailMissing, sms: smsMissing, bookingSms: bookingSms.missing },
    problems: { bookingSms: bookingSms.problems },
    smsDailyLimit: intVar(env, 'SMS_DAILY_LIMIT', 200, { min: 1, max: 100_000 }, problems),
  };
}

/** Booking SMS as set up: the switch, and the settings once all of them are present and valid. */
export type BookingSmsSettings = {
  /** BOOKING_SMS_ENABLED is true. */
  enabled: boolean;
  /** BOOKING_SMS_PROVIDER: exotel (the default) or mock. */
  provider: BookingSmsProvider;
  /** Every setting present and valid, switched on or not (`npm run sms:check` reads it). */
  config: BookingSmsConfig | null;
  /** The text that goes (or would go): EXOTEL_BOOKING_SMS_MESSAGE, or the built-in text the approved template matches. */
  message: string;
  /** Names of the variables still to set (never values). */
  missing: string[];
  /** Settings that are set but wrong: the variable and what is wrong, never its value. */
  problems: string[];
};

const EXOTEL_ACCOUNT_SID = /^[A-Za-z0-9._-]{2,64}$/;
const EXOTEL_CREDENTIAL = /^[^\s"'<>]{8,256}$/;
/**
 * A DLT header as registered: letters and digits, at most 11 ("an alphanumeric string of maximum eleven
 * characters", TCCCPR 2018). Patients see it as "XY-<header>-T"; the operator adds that prefix and suffix,
 * so they are never part of it. Whatever the operator approved goes in unchanged.
 */
const SENDER_ID = /^[A-Za-z0-9]{1,11}$/;
/** DLT ids are numbers (Exotel's example entity id has 19 digits). */
const DLT_ID = /^\d+$/;

/**
 * The booking confirmation SMS settings: the Exotel account and sender ID (shared with the codes), the
 * DLT entity, the booking template's id, approved text and category, and the switch. Booking SMS goes out
 * only when BOOKING_SMS_ENABLED is true and every setting is present and valid, so it is off by default,
 * and stays off while the category is unconfirmed. A missing or wrong booking SMS setting never stops the
 * app: booking SMS stays off and /api/health names the variable (never its value). Only formats that are
 * certainly wrong are refused here; `npm run sms:check` also warns about doubtful ones.
 */
export function loadBookingSmsSettings(env: EnvGetter, runtime: { onNetlify: boolean } = { onNetlify: onNetlifyRuntime() }): BookingSmsSettings {
  const providerName = env('BOOKING_SMS_PROVIDER')?.toLowerCase() ?? 'exotel';
  const provider: BookingSmsProvider = providerName === 'mock' ? 'mock' : 'exotel';
  const vars = {
    EXOTEL_ACCOUNT_SID: env('EXOTEL_ACCOUNT_SID'),
    EXOTEL_API_KEY: env('EXOTEL_API_KEY'),
    EXOTEL_API_TOKEN: env('EXOTEL_API_TOKEN'),
    EXOTEL_SMS_FROM: env('EXOTEL_SMS_FROM'),
    EXOTEL_DLT_ENTITY_ID: env('EXOTEL_DLT_ENTITY_ID'),
    EXOTEL_DLT_BOOKING_TEMPLATE_ID: env('EXOTEL_DLT_BOOKING_TEMPLATE_ID'),
    EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: env('EXOTEL_DLT_BOOKING_TEMPLATE_TEXT'),
    EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: env('EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY'),
  };
  const missing = Object.keys(vars).filter((name) => !vars[name as keyof typeof vars]);
  const problems: string[] = [];
  const check = (name: keyof typeof vars, pattern: RegExp, rule: string) => {
    const value = vars[name];
    if (value && !pattern.test(value)) problems.push(`${name} must be ${rule}`);
  };
  check('EXOTEL_ACCOUNT_SID', EXOTEL_ACCOUNT_SID, 'the Exotel account SID: letters, digits, ., _ and - only.');
  check('EXOTEL_API_KEY', EXOTEL_CREDENTIAL, "the API key from Exotel's API settings, without spaces or quotes.");
  check('EXOTEL_API_TOKEN', EXOTEL_CREDENTIAL, "the API token from Exotel's API settings, without spaces or quotes.");
  const from = vars.EXOTEL_SMS_FROM;
  if (from && !SENDER_ID.test(from)) {
    problems.push(
      from.includes('-')
        ? 'EXOTEL_SMS_FROM must be the header exactly as registered, without the "XY-" prefix or the "-T", "-S", "-P" or "-G" suffix the operator adds for patients.'
        : 'EXOTEL_SMS_FROM must be the DLT-approved header exactly as registered: letters and digits, at most 11.',
    );
  }
  check('EXOTEL_DLT_ENTITY_ID', DLT_ID, 'the DLT principal entity (PE) ID: digits only.');
  check('EXOTEL_DLT_BOOKING_TEMPLATE_ID', DLT_ID, "the booking template's DLT content template ID: digits only.");
  const category = vars.EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY?.toLowerCase();
  if (category && !Object.hasOwn(BOOKING_SMS_CATEGORIES, category)) {
    problems.push(
      category === 'promotional'
        ? "EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY can't be promotional: a booking confirmation never goes as a promotional message."
        : `EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY must be the category the operator approved: ${Object.keys(BOOKING_SMS_CATEGORIES).join(', ')}.`,
    );
  }
  const subdomain = env('EXOTEL_SUBDOMAIN') ?? EXOTEL_SUBDOMAINS[0];
  if (!(EXOTEL_SUBDOMAINS as readonly string[]).includes(subdomain)) problems.push(`EXOTEL_SUBDOMAIN must be one of: ${EXOTEL_SUBDOMAINS.join(', ')}.`);

  // The text sent: EXOTEL_BOOKING_SMS_MESSAGE when set, otherwise the built-in text (the approved
  // confirmation, or one of Kartha's two proposals) that the approved template matches.
  const custom = env('EXOTEL_BOOKING_SMS_MESSAGE');
  const template = vars.EXOTEL_DLT_BOOKING_TEMPLATE_TEXT;
  let message: string = custom ?? DEFAULT_BOOKING_SMS_MESSAGE;
  const fieldProblem = custom ? bookingMessageProblem(custom) : null;
  const copied = (['EXOTEL_DLT_BOOKING_TEMPLATE_TEXT', 'EXOTEL_BOOKING_SMS_MESSAGE'] as const)
    .map((name) => ({ name, problem: name === 'EXOTEL_BOOKING_SMS_MESSAGE' ? custom && copiedTextProblem(custom) : template && copiedTextProblem(template) }))
    .find((found) => found.problem);
  if (fieldProblem) problems.push(fieldProblem);
  else if (copied) {
    problems.push(
      `${copied.name} has ${copied.problem}, as a web page shows text: put the text exactly as the DLT portal approved it. Exotel's SMS settings page, for one, shows "&" as "&amp;", spaces as non-breaking ones and a line break as "<br />".`,
    );
  } else if (template && custom) {
    const aligned = alignBookingSms(custom, template);
    if (!aligned.ok) problems.push(aligned.problem);
  } else if (template) {
    const builtIn = BOOKING_SMS_MESSAGES.map((text) => builtInBookingSms(text, template)).find((text) => text !== null);
    if (builtIn) message = builtIn;
    else {
      // A problem in the template itself (a tag, or a variable too long for its fields), whitespace aside.
      const closest = BOOKING_SMS_MESSAGES.map((text) => alignBookingSms(oneSpace(text), oneSpace(template))).find(
        (a): a is Extract<BookingSmsAlignment, { ok: false }> => !a.ok && a.specific,
      );
      problems.push(
        closest?.problem ??
          `EXOTEL_DLT_BOOKING_TEMPLATE_TEXT matches no built-in text (the approved KARTHA AI confirmation, or Kartha's five- and three-variable proposals): put the approved wording, with {token}-style fields in place of its variables, in EXOTEL_BOOKING_SMS_MESSAGE.`,
      );
    }
  }

  if (!(BOOKING_SMS_PROVIDERS as readonly string[]).includes(providerName)) problems.push(`BOOKING_SMS_PROVIDER must be one of: ${BOOKING_SMS_PROVIDERS.join(', ')}.`);
  const appUrl = env('APP_URL')?.replace(/\/+$/, '');
  const statusCallbackBase = appUrl && /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(:\d{1,5})?$/i.test(appUrl) ? appUrl : null;
  // The switch: only "true" (in any case) turns booking SMS on. A wrong value is reported and leaves it off.
  const enabled = env('BOOKING_SMS_ENABLED')?.toLowerCase();
  // Reported after the settings are read, so a wrong switch leaves booking SMS off but still "configured".
  const switchProblem = enabled !== undefined && enabled !== 'true' && enabled !== 'false' ? ['BOOKING_SMS_ENABLED must be true or false; anything else keeps booking SMS off.'] : [];
  // How a confirmation learns that its call has ended. An SMS that really goes always waits for Exotel's
  // own Call Details; the offline stand-in exists only next to the mock provider.
  const callStatusName = env('BOOKING_SMS_CALL_STATUS')?.toLowerCase();
  const callStatus: BookingSmsCallStatus = callStatusName === 'exotel' || callStatusName === 'mock' ? callStatusName : provider === 'mock' ? 'mock' : 'exotel';
  if (callStatusName !== undefined && !(BOOKING_SMS_CALL_STATUSES as readonly string[]).includes(callStatusName)) {
    problems.push(`BOOKING_SMS_CALL_STATUS must be one of: ${BOOKING_SMS_CALL_STATUSES.join(', ')}.`);
  } else if (provider === 'exotel' && callStatus === 'mock') {
    problems.push('BOOKING_SMS_CALL_STATUS=mock only goes with BOOKING_SMS_PROVIDER=mock: an SMS that really goes waits for Exotel itself to confirm the call has ended.');
  }

  if (provider === 'mock') {
    // The mock needs no Exotel account or DLT approval: it sends the built-in text (or the one the
    // template given matches) to nobody. Never on a deployed site: not with an https:// APP_URL, and not
    // inside Netlify's runtime at all (a Deploy Preview may have no APP_URL).
    if (statusCallbackBase || runtime.onNetlify) {
      problems.push('BOOKING_SMS_PROVIDER=mock is for local development only (npm run dev), and is refused on Netlify or when APP_URL is an https:// site.');
    }
    // A local test call can still ask Exotel's real Call Details (read-only) while the mock sends nothing:
    // that needs the account's SID, API key and token.
    const callAccount = ['EXOTEL_ACCOUNT_SID', 'EXOTEL_API_KEY', 'EXOTEL_API_TOKEN'] as const;
    if (callStatus === 'exotel' && callAccount.some((name) => !vars[name])) {
      problems.push('BOOKING_SMS_CALL_STATUS=exotel needs EXOTEL_ACCOUNT_SID, EXOTEL_API_KEY and EXOTEL_API_TOKEN, to ask Exotel when the call has ended (the mock still sends no SMS).');
    }
    const mockCategory: BookingSmsCategory = category && Object.hasOwn(BOOKING_SMS_CATEGORIES, category) ? (category as BookingSmsCategory) : 'service_implicit';
    const config: BookingSmsConfig | null = problems.length
      ? null
      : {
          provider: 'mock',
          accountSid: callStatus === 'exotel' ? vars.EXOTEL_ACCOUNT_SID! : 'mock',
          apiKey: callStatus === 'exotel' ? vars.EXOTEL_API_KEY! : '',
          apiToken: callStatus === 'exotel' ? vars.EXOTEL_API_TOKEN! : '',
          subdomain: subdomain as SmsConfig['subdomain'],
          from: from && SENDER_ID.test(from) ? from : 'KARTHA',
          dltEntityId: '',
          dltTemplateId: 'mock',
          statusCallbackBase: null,
          template: template ?? taggedBookingTemplate(message),
          message,
          category: mockCategory,
          smsType: BOOKING_SMS_CATEGORIES[mockCategory],
          callStatus,
        };
    return { enabled: enabled === 'true', provider, config, message, missing: [], problems: [...problems, ...switchProblem] };
  }

  const config: BookingSmsConfig | null =
    missing.length || problems.length
      ? null
      : {
          provider: 'exotel',
          statusCallbackBase,
          accountSid: vars.EXOTEL_ACCOUNT_SID!,
          apiKey: vars.EXOTEL_API_KEY!,
          apiToken: vars.EXOTEL_API_TOKEN!,
          subdomain: subdomain as SmsConfig['subdomain'],
          from: from!,
          dltEntityId: vars.EXOTEL_DLT_ENTITY_ID!,
          dltTemplateId: vars.EXOTEL_DLT_BOOKING_TEMPLATE_ID!,
          template: template!,
          message,
          category: category as BookingSmsCategory,
          smsType: BOOKING_SMS_CATEGORIES[category as BookingSmsCategory],
          callStatus: 'exotel',
        };
  return { enabled: enabled === 'true', provider, config, message, missing, problems: [...problems, ...switchProblem] };
}

/** Why a booking text's fields are wrong, or null: each of BOOKING_SMS_FIELDS at most once, and always {token}. */
function bookingMessageProblem(message: string): string | null {
  const fields = [...message.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
  const known = fields.every((name) => (BOOKING_SMS_FIELDS as readonly string[]).includes(name));
  return known && new Set(fields).size === fields.length && fields.includes('token')
    ? null
    : `EXOTEL_BOOKING_SMS_MESSAGE may use each of {${BOOKING_SMS_FIELDS.join('}, {')}} once, and must include {token}.`;
}

/** Stands for one field while the booking message is lined up with a template. */
const FIELD_MARK = '\u0000';

/**
 * One variable of the approved template, lined up with the text sent: its tag and limit, the fields it
 * holds (usually one), and the text around them inside the variable (`around` has one more entry than
 * `fields`, e.g. ["", ", ", ""] for "{date}, {time}").
 */
export type BookingSmsVariable = { tag: DltTag; maxChars: number; fields: BookingSmsField[]; around: string[] };
export type BookingSmsAlignment =
  | { ok: true; fixed: string[]; variables: BookingSmsVariable[] }
  /** `specific`: the problem is in the template itself (an unknown tag, or a variable's tag or length), not just that it doesn't line up. */
  | { ok: false; problem: string; specific: boolean };

/**
 * Lines the booking text (with {token}-style fields) up with the approved DLT template (with tags): the
 * template's fixed text must appear in the text character for character, and each variable holds one
 * field, or several with the text between them (e.g. "{date}, {time}") when together they can't pass the
 * variable's limit. A #numeric# variable holds only the token, and the SMS has no link, app link,
 * callback number or email for the other tags. A problem names the variable, never the text.
 */
export function alignBookingSms(message: string, template: string): BookingSmsAlignment {
  const name = 'EXOTEL_DLT_BOOKING_TEMPLATE_TEXT';
  const parsed = parseDltTemplate(template);
  if ('unknownTag' in parsed) {
    return {
      ok: false,
      specific: true,
      problem: `${name} has a variable tag Kartha doesn't know; it reads {#numeric#} (or {#number#}), {#alphanumeric#} and {#var#}, and Exotel's %d and %s.`,
    };
  }
  const fields = [...message.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1] as BookingSmsField);
  const marked = message.replace(/\{[a-z_]+\}/g, FIELD_MARK);
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const variable = '(\\u0000(?:[^\\u0000]*?\\u0000)*?)';
  const match = new RegExp(`^${parsed.fixed.map(escape).join(variable)}$`).exec(marked);
  if (!match) {
    return {
      ok: false,
      specific: false,
      problem: `${name} doesn't line up with the booking text (EXOTEL_BOOKING_SMS_MESSAGE or the built-in one): its fixed text must appear in the text character for character, with a variable in place of each field (${parsed.tags.length} variables, ${fields.length} fields).`,
    };
  }
  const variables: BookingSmsVariable[] = [];
  let next = 0;
  for (const [i, tag] of parsed.tags.entries()) {
    const around = match[i + 1].split(FIELD_MARK);
    const covered = fields.slice(next, (next += around.length - 1));
    const maxChars = DLT_TAG_MAX_CHARS[tag];
    const tokenAlone = covered.length === 1 && covered[0] === 'token' && around.every((text) => text === '');
    if (DLT_WHITELIST_TAGS.includes(tag) || ((tag === 'numeric' || tag === 'number') && !tokenAlone)) {
      return { ok: false, specific: true, problem: `${name} tags variable ${i + 1} as {#${tag}#}, which {${covered.join('}, {')}} can't meet.` };
    }
    // One field alone is cut to the limit; several together must always fit it (a name counts as the whole limit).
    const longest = around.join('').length + covered.reduce((sum, field) => sum + (BOOKING_SMS_FIELD_CHARS[field] ?? maxChars), 0);
    if (covered.length > 1 && longest > maxChars) {
      return { ok: false, specific: true, problem: `${name} puts {${covered.join('} and {')}} in variable ${i + 1}, which can be longer than the ${maxChars} characters a {#${tag}#} variable allows.` };
    }
    variables.push({ tag, maxChars, fields: covered, around });
  }
  return { ok: true, fixed: parsed.fixed, variables };
}

/** Why the booking text doesn't follow the approved template (alignBookingSms), or null when it does. */
export function bookingTemplateMismatch(message: string, template: string): string | null {
  const aligned = alignBookingSms(message, template);
  return aligned.ok ? null : aligned.problem;
}

/** Each run of whitespace as one space: how a built-in text is recognised in a template that breaks a line where it has a space. */
const oneSpace = (text: string) => text.replace(/\s+/g, ' ');

/**
 * A built-in text (BOOKING_SMS_MESSAGES) as it must go with this approved template, or null when it doesn't
 * follow the template. The fixed text always comes from the template: where the approved text has a line
 * break, or two spaces, where the built-in wording has one space, the SMS has it too, because the operator
 * compares the SMS with its template character for character. Any other difference (a letter, a sign, or a
 * space missing or added between words) means the built-in text doesn't follow it.
 */
export function builtInBookingSms(text: string, template: string): string | null {
  if (alignBookingSms(text, template).ok) return text;
  const parsed = parseDltTemplate(template);
  const loose = alignBookingSms(oneSpace(text), oneSpace(template));
  if (!loose.ok || 'unknownTag' in parsed) return null;
  const inside = (variable: BookingSmsVariable) => variable.around.map((around, j) => around + (j < variable.fields.length ? `{${variable.fields[j]}}` : '')).join('');
  return parsed.fixed.map((fixed, i) => fixed + (i < loose.variables.length ? inside(loose.variables[i]) : '')).join('');
}

/** Which built-in text a booking text is, whitespace aside, or null for wording of the operator's own. */
export function builtInBookingText(message: string): (typeof BOOKING_SMS_MESSAGES)[number] | null {
  return BOOKING_SMS_MESSAGES.find((text) => oneSpace(text) === oneSpace(message)) ?? null;
}

/**
 * The AI settings. AI_PROVIDER picks the service; only that provider's variables are read and
 * required. Without AI_PROVIDER, the older KARTHA_AI_MODE decides (mock, or Anthropic directly).
 * A missing key is not a startup problem: chat answers "not available" until it is set, and the rest
 * of the app keeps working.
 */
export function loadAiConfig(env: EnvGetter, problems: string[]): AiConfig {
  const legacyMode = env('KARTHA_AI_MODE');
  if (legacyMode && legacyMode !== 'claude' && legacyMode !== 'mock') problems.push("KARTHA_AI_MODE must be 'claude' or 'mock'.");
  const providerName = env('AI_PROVIDER') ?? (legacyMode === 'mock' ? 'mock' : 'anthropic');
  if (!(AI_PROVIDERS as readonly string[]).includes(providerName)) problems.push(`AI_PROVIDER must be one of: ${AI_PROVIDERS.join(', ')}.`);
  const provider = providerName as AiProvider;

  const effort = (env('ANTHROPIC_EFFORT') ?? DEFAULT_EFFORT) as Effort;
  const claudeModel = (name: 'ANTHROPIC_MODEL' | 'KIE_MODEL') => {
    const model = env(name) ?? DEFAULT_MODEL;
    if (!isSupportedModel(model)) problems.push(`${name} is not a supported model ID. Use one of: ${Object.keys(SUPPORTED_MODELS).join(', ')}.`);
    if (!(EFFORT_LEVELS as readonly string[]).includes(effort)) problems.push(`ANTHROPIC_EFFORT must be one of: ${EFFORT_LEVELS.join(', ')}.`);
    return model;
  };
  const withKey = (live: AiMode, keyName: string, model: string, baseUrl: string | null = null): AiConfig => {
    const apiKey = env(keyName) ?? null;
    return { mode: apiKey ? live : 'not_configured', provider, apiKey, model, effort, baseUrl, missing: apiKey ? null : keyName };
  };

  switch (provider) {
    case 'gemini': {
      const model = env('GEMINI_MODEL') ?? DEFAULT_GEMINI_MODEL;
      if (!isSupportedGeminiModel(model)) problems.push(`GEMINI_MODEL is not a supported model ID. Use one of: ${Object.keys(SUPPORTED_GEMINI_MODELS).join(', ')}.`);
      return withKey('gemini', 'GEMINI_API_KEY', model);
    }
    case 'kie': {
      const model = claudeModel('KIE_MODEL');
      const baseUrl = (env('KIE_BASE_URL') ?? DEFAULT_KIE_BASE_URL).replace(/\/+$/, '');
      if (!/^https:\/\/[^\s/]+(\/\S*)?$/.test(baseUrl)) problems.push('KIE_BASE_URL must be an https:// URL (default https://api.kie.ai/anthropic).');
      return withKey('kie', 'KIE_API_KEY', model, baseUrl);
    }
    case 'mock':
      // The offline mock stands in for Claude, so it uses the Claude settings; no key is needed.
      return { mode: 'mock', provider, apiKey: null, model: claudeModel('ANTHROPIC_MODEL'), effort, baseUrl: null, missing: null };
    default:
      return withKey('claude', 'ANTHROPIC_API_KEY', claudeModel('ANTHROPIC_MODEL'));
  }
}

/** A decimal such as 0.92 or -1.0, within `range`. */
function numberVar(env: EnvGetter, name: string, fallback: number, range: { min: number; max: number }, problems: string[]): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^[-+]?\d+(\.\d+)?$/.test(raw) || value < range.min || value > range.max) {
    problems.push(`${name} must be a number from ${range.min} to ${range.max}.`);
    return fallback;
  }
  return value;
}

function intVar(env: EnvGetter, name: string, fallback: number, range: { min: number; max: number }, problems: string[]): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    problems.push(`${name} must be a whole number from ${range.min} to ${range.max}.`);
    return fallback;
  }
  return value;
}
