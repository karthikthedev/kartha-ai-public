import type { BookingSmsConfig, ExotelSmsAccount, ExotelSmsType, SmsConfig } from '../config.ts';
import { maskPhone } from '../phone.ts';
import { randomToken } from '../security.ts';
import type { Accepted } from './types.ts';

/** How long one send may take before Kartha stops waiting for Exotel's answer (the send then counts as unconfirmed). */
export const EXOTEL_SMS_TIMEOUT_MS = 10_000;

export type SmsSender = { sendCode(to: string, code: string): Promise<Accepted> };
/**
 * Sends a booking SMS; `body` must already match the approved DLT template. `statusCallback` is the URL
 * Exotel posts the delivery report to.
 */
export type BookingSmsSender = {
  provider: BookingSmsConfig['provider'];
  send(to: string, body: string, options?: { statusCallback?: string }): Promise<Accepted>;
};

/**
 * Exotel's refusals that are uncertain all the same: 429 (too many requests, Exotel codes 40402 and 40404)
 * and 503 (throttle limit, code 40405, in its SMS status codes; "service temporarily down" in its general
 * error codes). Exotel documents both as errors, but none of its pages (read 3 Dec 2026) says that a request
 * answered with either was not processed, or that sending it again can't make a duplicate. So, like any
 * other 5xx, a timeout or a connection lost mid-way, they are unconfirmed: never sent again, and never
 * called "not sent". Only Exotel's written word that these requests are never processed would make them
 * retryable again.
 */
const UNCERTAIN_HTTP = new Set([429, 503]);
/**
 * Connection errors that show the request never reached Exotel: no address for its host (ENOTFOUND,
 * EAI_AGAIN) or the connection refused (ECONNREFUSED). These alone are retryable: nothing was sent.
 */
const UNSENT_ERRORS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

function networkFailure(error: unknown): Accepted {
  // No answer in time: Exotel may have queued it all the same.
  if (error instanceof Error && error.name === 'TimeoutError') return { ok: false, reason: 'timeout', uncertain: true };
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof code === 'string' && UNSENT_ERRORS.has(code)) return { ok: false, reason: 'no_connection', retryable: true };
  // Any other failure (a reset, a dropped connection) may come after Exotel read the request.
  return { ok: false, reason: 'network_error', uncertain: true };
}

/**
 * How Exotel's HTTP answer (other than a 2xx) classes the SMS. A redirect (3xx, never followed: the request
 * says `redirect: 'manual'`) isn't in Exotel's documentation for this API, and a server may answer a POST
 * it has processed with one, so it is uncertain; so are 429, 503 and any other 5xx (UNCERTAIN_HTTP). Any
 * other 4xx is Exotel refusing the request (400 bad request, 401 or 403 credentials, 404 a wrong path or
 * account): a definite failure, never retried.
 */
function answerFailure(res: Response): Accepted {
  // `opaqueredirect`: how a fetch that refuses to follow reports a redirect where it hides the status.
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    return { ok: false, reason: res.status >= 300 ? `http_${res.status}` : 'http_redirect', uncertain: true };
  }
  const reason = `http_${res.status}`;
  return res.status >= 500 || UNCERTAIN_HTTP.has(res.status) ? { ok: false, reason, uncertain: true } : { ok: false, reason };
}

/**
 * Exotel's send-SMS endpoint, as its Send SMS API reference gives it: `POST /v1/Accounts/{sid}/Sms/send`
 * (developer.exotel.com, read 1 Dec 2026; the owner checked it again on 3 Dec 2026), with a JSON answer in
 * its example. Exotel's general Authentication page lists `/Sms/send.json` instead; the reference for the
 * API itself is the more specific source, so this follows it, as the app has since 1 Dec 2026. Neither
 * form has been tried against the live API yet (UNVERIFIED until the first controlled booking): the
 * request asks for JSON (Accept), and the answer is read as JSON or as Exotel's older XML. An answer that
 * can't be read never counts as "not sent" (readExotelSmsAnswer, sendExotelSms).
 */
export const exotelSmsUrl = (config: Pick<SmsConfig, 'subdomain' | 'accountSid'>) =>
  `https://${config.subdomain}/v1/Accounts/${encodeURIComponent(config.accountSid)}/Sms/send`;

/**
 * The message id and status in Exotel's answer. The reference shows the answer as JSON
 * (`{"SMSMessage": {"Sid": …, "Status": "queued", …}}`) without saying which format comes by default, and
 * Exotel's older v1 answers are XML (`<TwilioResponse><SMSMessage><Sid>…</Sid>…<Status>…</Status>`), so
 * either is read; the request asks for JSON. Null when the answer is neither (UNVERIFIED until the first
 * live SMS).
 */
function readExotelSmsAnswer(text: string): { sid: unknown; status: unknown } | null {
  try {
    const data = JSON.parse(text) as { SMSMessage?: { Sid?: unknown; Status?: unknown } } | null;
    return { sid: data?.SMSMessage?.Sid, status: data?.SMSMessage?.Status };
  } catch {
    const message = /<SMSMessage\b[^>]*>([\s\S]*?)<\/SMSMessage>/.exec(text)?.[1];
    if (message === undefined) return null;
    const field = (name: string) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(message)?.[1];
    return { sid: field('Sid'), status: field('Status') };
  }
}

/** A message id as Kartha keeps it: 1 to 100 visible characters, no spaces (sms_messages.provider_ref). */
const MESSAGE_ID = /^[\x21-\x7e]{1,100}$/;

/**
 * Sends one SMS through Exotel (developer.exotel.com, SMS API), with the DLT entity and template ids
 * that Indian operators require and the SmsType for the template's DLT category; the text must match the
 * approved template. Never retries, and never follows a redirect.
 * `ok: true` means Exotel accepted (queued) the message, not that it was delivered. A refusal (a 4xx other
 * than 429, or a `failed` status in the answer) is a definite failure. `retryable` only when the request
 * certainly never reached Exotel (no address, or the connection refused). Anything after which Exotel may
 * have queued it (a timeout, a 429, 503 or other 5xx, a redirect, a connection lost mid-way, a 2xx without
 * a message id Kartha can read) is `uncertain`, never "not sent". Exotel keeps `high` priority for OTP,
 * bank and delivery messages and warns that misuse may hurt delivery, so only verification codes use it.
 */
async function sendExotelSms(
  account: ExotelSmsAccount,
  send: typeof fetch,
  to: string,
  body: string,
  sms: { templateId: string; smsType: ExotelSmsType; priority: 'high' | 'normal'; statusCallback?: string },
): Promise<Accepted> {
  const form = new URLSearchParams({
    From: account.from,
    To: to,
    Body: body,
    DltEntityId: account.dltEntityId,
    DltTemplateId: sms.templateId,
    SmsType: sms.smsType,
    Priority: sms.priority,
  });
  // "URL to receive delivery status notifications (form-encoded POST)" (Send SMS API reference).
  if (sms.statusCallback) form.set('StatusCallback', sms.statusCallback);
  let res: Response;
  try {
    res = await send(exotelSmsUrl(account), {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${account.apiKey}:${account.apiToken}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
      // A redirect is never followed: following would send the POST again elsewhere, or as a GET.
      redirect: 'manual',
      signal: AbortSignal.timeout(EXOTEL_SMS_TIMEOUT_MS),
    });
  } catch (error) {
    return networkFailure(error);
  }
  // Exotel's support article on the SMS API says to rely on the HTTP status, never on the error message.
  if (!res.ok) return answerFailure(res);
  // A 2xx says Exotel took the request: without a message id Kartha can read, whether it queued the SMS is
  // unknown, so it is never counted as not sent (nor sent again).
  const answer = readExotelSmsAnswer(await res.text().catch(() => ''));
  const sid = typeof answer?.sid === 'string' ? answer.sid.trim() : '';
  if (!MESSAGE_ID.test(sid)) return { ok: false, reason: 'no_message_id', uncertain: true };
  // `failed` and `failed-dnd` are final failures; any other status (queued, sending, submitted, sent) is accepted.
  const status = answer?.status;
  if (status === 'failed' || status === 'failed-dnd') return { ok: false, reason: status.replace('-', '_') };
  return { ok: true, id: sid };
}

/** Verification codes for owner accounts: OTPs, which Exotel's API sends as `transactional`. */
export function createExotelSender(config: SmsConfig, send: typeof fetch = globalThis.fetch): SmsSender {
  return {
    sendCode: (to, code) => sendExotelSms(config, send, to, config.otpMessage.replace('{code}', code), { templateId: config.dltTemplateId, smsType: 'transactional', priority: 'high' }),
  };
}

/** Booking SMS to patients, with the SmsType for the template's approved category. */
export function createBookingSmsSender(config: BookingSmsConfig, send: typeof fetch = globalThis.fetch): BookingSmsSender {
  if (config.provider === 'mock') return createMockBookingSmsSender();
  return {
    provider: 'exotel',
    send: (to, body, options) =>
      sendExotelSms(config, send, to, body, { templateId: config.dltTemplateId, smsType: config.smsType, priority: 'normal', statusCallback: options?.statusCallback }),
  };
}

/**
 * The offline stand-in for local development (BOOKING_SMS_PROVIDER=mock): sends nothing and makes no
 * request. It logs the text with the number masked and answers with a `mock_` id, so the booking, the
 * SMS record and the delivery-report endpoint can be tried without Exotel. Never proof that an SMS works.
 */
export function createMockBookingSmsSender(log: (line: string) => void = (line) => console.info(line)): BookingSmsSender {
  return {
    provider: 'mock',
    async send(to, body) {
      const id = `mock_${randomToken(12)}`;
      log(`[sms:mock] not sent (mock provider) to ${maskPhone(to)}, ${body.length} characters, id ${id}:\n${body}`);
      return { ok: true, id };
    },
  };
}
