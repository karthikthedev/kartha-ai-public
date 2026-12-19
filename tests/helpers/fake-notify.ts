/**
 * Scripted stand-ins for Resend (email) and Exotel (SMS), plugged in as the network behind the real
 * adapters, like fake-claude.ts does for Claude. They accept every message unless a failure is
 * queued, and record exactly what the app sent. They only exist in tests: the app has no mock mode
 * for email or codes (booking SMS's BOOKING_SMS_PROVIDER=mock is for local development and sends nothing).
 */
import { DEFAULT_BOOKING_SMS_MESSAGE, DEFAULT_OTP_MESSAGE, taggedBookingTemplate, type NotifyConfig } from '../../src/server/config.ts';
import { RESEND_API_URL } from '../../src/server/notify/email.ts';

export type SentEmail = {
  url: string;
  headers: Headers;
  body: { from: string; to: string[]; reply_to: string; subject: string; text: string };
};
export type SentSms = { url: string; headers: Headers; form: URLSearchParams };

const urlOf = (input: Parameters<typeof fetch>[0]) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
let seq = 0;

export class FakeResend {
  readonly sent: SentEmail[] = [];
  private failures: Response[] = [];

  /** Makes the next send fail (by default with Resend's documented 500 application_error). */
  failNext(response = new Response(JSON.stringify({ statusCode: 500, name: 'application_error', message: 'Unexpected error' }), { status: 500 })): this {
    this.failures.push(response);
    return this;
  }

  to(address: string): SentEmail[] {
    return this.sent.filter((m) => m.body.to.includes(address));
  }

  readonly fetch: typeof fetch = async (input, init) => {
    this.sent.push({ url: urlOf(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const failure = this.failures.shift();
    if (failure) return failure;
    return new Response(JSON.stringify({ id: `email_test_${++seq}` }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

/** One call as the fake's Call Details reports it. */
export type FakeCall = { status: string; endTime: string | null };

/** Connection errors after which Node's fetch never sent the request. */
const NO_CONNECTION = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

/** The error Node's fetch throws when no connection was made (ENOTFOUND, EAI_AGAIN, ECONNREFUSED) or one was lost (ECONNRESET). */
export const connectionError = (code: 'ENOTFOUND' | 'EAI_AGAIN' | 'ECONNREFUSED' | 'ECONNRESET') => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });

/** The error fetch throws when its AbortSignal.timeout fires: no answer in time. */
export const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

export class FakeExotel {
  readonly sent: SentSms[] = [];
  /** SMS requests that never reached Exotel: no address for its host, or the connection refused (failNext with an error). */
  readonly unreached: SentSms[] = [];
  private failures: (Response | Error)[] = [];
  /**
   * Exotel's Call Details for the calls the tests make. A call it doesn't know is live ("in-progress",
   * EndTime null, as in Exotel's example of a live call) until the test ends it (endCall).
   */
  readonly calls = new Map<string, FakeCall>();
  /** Every CallSid the app asked Call Details about, in order. */
  readonly callLookups: string[] = [];
  private callFailures: Response[] = [];
  /**
   * What Bulk Call Details says about recent incoming calls: some, none, an error (HTTP 500), or `listed`:
   * the calls in listedCalls that the query's DateCreated filter takes.
   */
  recentCalls: 'some' | 'none' | 'error' | 'listed' = 'some';
  /**
   * With recentCalls `listed`: the incoming calls Exotel lists (only calls that are over: live, it leaves a
   * call out), each by its DateCreated as Exotel writes it, "YYYY-MM-DD HH:MM:SS" in India time. The
   * filter is read on that same clock.
   */
  readonly listedCalls: string[] = [];
  /** Every Bulk Call Details query the app made. */
  readonly callLists: URLSearchParams[] = [];

  /**
   * Makes the next send fail: with Exotel's answer (by default HTTP 400), or with an error thrown instead of
   * any answer (connectionError, timeoutError). An error whose cause says no connection was made never
   * reached Exotel: that request is in `unreached`, not `sent`. Any other error (a timeout, a reset) came
   * after Exotel got the request, which is in `sent`.
   */
  failNext(response: Response | Error = new Response(JSON.stringify({ RestException: { Status: 400, Message: 'Bad request' } }), { status: 400 })): this {
    this.failures.push(response);
    return this;
  }

  /** The caller's call is over: Call Details now reports it with a final status and an EndTime. */
  endCall(callSid: string, endTime: string | null = '2026-10-15 18:07:00', status = 'completed'): this {
    this.calls.set(callSid, { status, endTime });
    return this;
  }

  /** Makes the next Call Details question fail (by default with HTTP 500). */
  failNextCallLookup(response = new Response(JSON.stringify({ RestException: { Status: 500, Message: 'Server error' } }), { status: 500 })): this {
    this.callFailures.push(response);
    return this;
  }

  private callDetails(callSid: string): Response {
    this.callLookups.push(callSid);
    const failure = this.callFailures.shift();
    if (failure) return failure;
    const call = this.calls.get(callSid) ?? { status: 'in-progress', endTime: null };
    return Response.json({
      Call: { Sid: callSid, ParentCallSid: null, Status: call.status, StartTime: '2026-10-15 18:05:00', EndTime: call.endTime, Duration: call.endTime ? '95' : null, Direction: 'inbound', From: '09845000000', To: '08047000000' },
    });
  }

  /**
   * Bulk Call Details for listedCalls: the ones its DateCreated filter ("gte:<from>;lte:<to>", both ends
   * included) takes, newest first, or a 400 for a filter Exotel's format doesn't allow.
   */
  private callList(query: URLSearchParams): Response {
    const range = /^gte:(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2});lte:(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})$/.exec(query.get('DateCreated') ?? '');
    if (!range) return new Response(JSON.stringify({ RestException: { Status: 400, Message: 'Invalid DateCreated' } }), { status: 400 });
    // Fixed-width times on one clock: their text order is their time order.
    const taken = this.listedCalls.filter((created) => range[1] <= created && created <= range[2]).sort().reverse();
    const calls = taken.slice(0, Number(query.get('PageSize') ?? '50')).map((created, i) => ({ Sid: `listed_call_${i + 1}`, Status: 'completed', Direction: 'inbound', DateCreated: created }));
    return Response.json({ Metadata: { Total: taken.length, PageSize: calls.length }, Calls: calls });
  }

  /** The SMS requests to `phone` that reached Exotel. */
  to(phone: string): SentSms[] {
    return this.sent.filter((m) => m.form.get('To') === phone);
  }

  /** Every SMS request the app made to `phone`, whether it reached Exotel or not (unreached). */
  requestsTo(phone: string): SentSms[] {
    return [...this.sent, ...this.unreached].filter((m) => m.form.get('To') === phone);
  }

  /** The code in the newest SMS sent to `phone`. */
  lastCode(phone: string): string {
    const code = /\b(\d{6})\b/.exec(this.to(phone).at(-1)?.form.get('Body') ?? '')?.[1];
    if (!code) throw new Error(`No code was texted to ${phone}`);
    return code;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(urlOf(input));
    const lookup = /\/Calls\/([^/]+)\.json$/.exec(url.pathname)?.[1];
    if (lookup && (init?.method ?? 'GET') === 'GET') return this.callDetails(decodeURIComponent(lookup));
    if (/\/Calls\.json$/.test(url.pathname) && (init?.method ?? 'GET') === 'GET') {
      this.callLists.push(url.searchParams);
      if (this.recentCalls === 'error') return new Response('{}', { status: 500 });
      if (this.recentCalls === 'listed') return this.callList(url.searchParams);
      return Response.json({ Metadata: { Total: this.recentCalls === 'some' ? 1 : 0, PageSize: 1 }, Calls: this.recentCalls === 'some' ? [{ Sid: 'recent_call', Status: 'completed' }] : [] });
    }
    const request = { url: urlOf(input), headers: new Headers(init?.headers), form: new URLSearchParams(String(init?.body)) };
    const failure = this.failures.shift();
    if (failure instanceof Error && NO_CONNECTION.has(String((failure.cause as { code?: unknown } | undefined)?.code))) {
      this.unreached.push(request);
      throw failure;
    }
    this.sent.push(request);
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    return new Response(JSON.stringify({ SMSMessage: { Sid: `sms_test_${++seq}`, Status: 'queued' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

/** Sends each request to the right fake by URL; any other request fails the test. */
export function notifyNetwork(email: FakeResend, sms: FakeExotel): typeof fetch {
  return async (input, init) => {
    const url = urlOf(input);
    if (url === RESEND_API_URL) return email.fetch(input, init);
    if (/^https:\/\/api(\.in)?\.exotel\.com\//.test(url)) return sms.fetch(input, init);
    throw new Error(`Unexpected request to ${url}`);
  };
}

/** The reset token in a reset email's link. */
export function resetTokenFrom(email: SentEmail | undefined): string {
  const token = /#token=([A-Za-z0-9_-]+)/.exec(email?.body.text ?? '')?.[1];
  if (!token) throw new Error('No reset link in that email');
  return token;
}

/** Both channels configured, with obviously fake credentials. */
export const TEST_NOTIFY_CONFIG: NotifyConfig = {
  email: { provider: 'resend', apiKey: 're_test', from: 'Kartha <no-reply@notify.kartha.test>', replyTo: 'support@kartha.test', appUrl: 'https://kartha.test' },
  sms: {
    provider: 'exotel',
    accountSid: 'kartha_test',
    apiKey: 'exotel-key',
    apiToken: 'exotel-token',
    subdomain: 'api.exotel.com',
    from: 'KARTHA',
    dltEntityId: '1101000000000000001',
    dltTemplateId: '1107000000000000001',
    otpMessage: DEFAULT_OTP_MESSAGE,
  },
  bookingSms: {
    provider: 'exotel',
    accountSid: 'kartha_test',
    apiKey: 'exotel-key',
    apiToken: 'exotel-token',
    subdomain: 'api.exotel.com',
    from: 'KARTHA',
    dltEntityId: '1101000000000000001',
    dltTemplateId: '1107000000000000002',
    statusCallbackBase: 'https://kartha.test',
    template: taggedBookingTemplate(DEFAULT_BOOKING_SMS_MESSAGE),
    message: DEFAULT_BOOKING_SMS_MESSAGE,
    category: 'service_implicit',
    smsType: 'transactional',
    callStatus: 'exotel',
  },
  bookingSmsEnabled: true,
  bookingSmsConfigured: true,
  missing: { email: [], sms: [], bookingSms: [] },
  problems: { bookingSms: [] },
  smsDailyLimit: 200,
};
