import { describe, expect, it } from 'vitest';
import { site } from '../src/config/site.ts';
import { bookingSmsParts, bookingSmsText, confirmationSmsText, joinWithin } from '../src/server/booking/confirm.ts';
import { shortDateLabel, slotLabel } from '../src/server/booking/format.ts';
import { bookingSmsReadiness, type BookingSmsReadiness } from '../src/server/booking/sms-readiness.ts';
import { addDays, MAX_TOKEN, zonedInstant } from '../src/server/booking/slots.ts';
import {
  APPROVED_BOOKING_SMS_MESSAGE,
  BOOKING_SMS_FIELD_CHARS,
  DEFAULT_BOOKING_SMS_MESSAGE,
  DEFAULT_OTP_MESSAGE,
  loadBookingConfig,
  loadNotifyConfig,
  taggedBookingTemplate,
  THREE_VARIABLE_BOOKING_SMS_MESSAGE,
} from '../src/server/config.ts';
import {
  copiedTextProblem,
  DLT_TAG_MAX_CHARS,
  exotelPlaceholder,
  exotelTemplateText,
  fitsDltTag,
  isPlainSms,
  joinedVariables,
  parseDltTemplate,
  smsParts,
  toPlainSms,
  type DltTemplate,
} from '../src/server/notify/dlt.ts';
import { createResendSender, RESEND_API_URL } from '../src/server/notify/email.ts';
import { createBookingSmsSender, createExotelSender } from '../src/server/notify/sms.ts';
import { createNotifier } from '../src/server/notify/index.ts';
import { connectionError, FakeExotel, FakeResend, TEST_NOTIFY_CONFIG, timeoutError } from './helpers/fake-notify.ts';

/** The booking templates proposed for DLT approval (stand-ins until the portal approves the final text). */
const FIVE_TEMPLATE = 'Token {#numeric#} with {#alphanumeric#} at {#alphanumeric#} is booked for {#alphanumeric#}, {#alphanumeric#}. Please come 10 minutes early. -Kartha';
const THREE_TEMPLATE = 'Your appointment ({#alphanumeric#}) is confirmed for ({#alphanumeric#}). Token {#numeric#}. Please arrive 10 minutes early. -Kartha';
/** The five-variable text with untagged variables, as templates were registered before TRAI's direction of 18 Nov 2025. */
const UNTAGGED_TEMPLATE = 'Token {#var#} with {#var#} at {#var#} is booked for {#var#}, {#var#}. Please come 10 minutes early. -Kartha';
/**
 * The booking confirmation template the operator approved, as the owner gave its wording on 1 Dec 2026:
 * the clinic, the doctor, the token, then the date and time.
 */
const APPROVED_TEMPLATE =
  'KARTHA AI: We are pleased to confirm your appointment at {#alphanumeric#} with {#alphanumeric#}. Your Token Number is {#numeric#}. Appointment Date & Time: {#alphanumeric#}. -Making Every Visit Count.';

/** The Resend and Exotel adapters, and the settings that switch each channel on. */

const emailConfig = TEST_NOTIFY_CONFIG.email!;
const smsConfig = TEST_NOTIFY_CONFIG.sms!;
const message = { to: 'owner@example.com', subject: 'Hello', text: 'Plain text body' };

describe('Resend adapter', () => {
  it('sends plain text to one recipient, with the key as a bearer token and replies to the business inbox', async () => {
    const fake = new FakeResend();
    const result = await createResendSender(emailConfig, fake.fetch).send(message);
    expect(result).toEqual({ ok: true, id: expect.stringMatching(/^email_test_/) });
    expect(fake.sent).toHaveLength(1);
    const [sent] = fake.sent;
    expect(sent.url).toBe(RESEND_API_URL);
    expect(sent.headers.get('authorization')).toBe('Bearer re_test');
    expect(sent.headers.get('content-type')).toBe('application/json');
    expect(sent.body).toEqual({ from: emailConfig.from, to: ['owner@example.com'], reply_to: 'support@kartha.test', subject: 'Hello', text: 'Plain text body' });
  });

  it('reports a refusal by status and error name, and does not retry', async () => {
    const fake = new FakeResend().failNext(new Response(JSON.stringify({ statusCode: 422, name: 'validation_error', message: 'Invalid `to` field.' }), { status: 422 }));
    expect(await createResendSender(emailConfig, fake.fetch).send(message)).toEqual({ ok: false, reason: 'http_422_validation_error' });
    expect(fake.sent).toHaveLength(1);
  });

  it('treats a network failure or an answer without an id as not accepted', async () => {
    const offline = createResendSender(emailConfig, async () => {
      throw new TypeError('fetch failed');
    });
    expect(await offline.send(message)).toEqual({ ok: false, reason: 'network_error' });
    const noId = createResendSender(emailConfig, async () => new Response('{}', { status: 200 }));
    expect(await noId.send(message)).toEqual({ ok: false, reason: 'no_message_id' });
  });
});

describe('Exotel adapter', () => {
  it('posts the code with the DLT ids as a form, with basic auth, asking for JSON', async () => {
    const fake = new FakeExotel();
    const result = await createExotelSender(smsConfig, fake.fetch).sendCode('+919845012345', '042917');
    expect(result).toEqual({ ok: true, id: expect.stringMatching(/^sms_test_/) });
    const [sent] = fake.sent;
    // Exactly the URL Exotel's Send SMS reference documents (no .json suffix).
    expect(sent.url).toBe('https://api.exotel.com/v1/Accounts/kartha_test/Sms/send');
    expect(sent.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(sent.headers.get('authorization')).toBe(`Basic ${Buffer.from('exotel-key:exotel-token').toString('base64')}`);
    expect(sent.headers.get('accept')).toBe('application/json');
    expect(sent.form.get('Body')).toBe(DEFAULT_OTP_MESSAGE.replace('{code}', '042917'));
    expect(sent.form.get('DltEntityId')).toBe(smsConfig.dltEntityId);
    expect(sent.form.get('DltTemplateId')).toBe(smsConfig.dltTemplateId);
    expect(sent.form.get('SmsType')).toBe('transactional');
    expect(sent.form.get('Priority')).toBe('high'); // Exotel keeps high priority for OTPs
  });

  it('uses the Mumbai host when configured', async () => {
    const fake = new FakeExotel();
    await createExotelSender({ ...smsConfig, subdomain: 'api.in.exotel.com' }, fake.fetch).sendCode('+919845012345', '111111');
    expect(fake.sent[0].url).toBe('https://api.in.exotel.com/v1/Accounts/kartha_test/Sms/send');
  });

  it("reads Exotel's answer as JSON or as XML, because its reference doesn't say which it sends by default", async () => {
    const answering = (body: string, type: string) => createExotelSender(smsConfig, async () => new Response(body, { status: 200, headers: { 'content-type': type } }));
    const send = (body: string, type: string) => answering(body, type).sendCode('+919845012345', '111111');
    // The JSON the reference shows.
    expect(await send(JSON.stringify({ SMSMessage: { Sid: 'sms_sid_value', AccountSid: 'kartha_test', Status: 'queued' } }), 'application/json')).toEqual({ ok: true, id: 'sms_sid_value' });
    // The XML of Exotel's older v1 answers: the message's own Sid (not AccountSid) and its Status.
    const xml = (status: string) =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<TwilioResponse>\n <SMSMessage>\n  <AccountSid>kartha_test</AccountSid>\n  <Sid>b6aa8f1b4b4a1b2c3d4e5f60</Sid>\n  <DateSent/>\n  <Status>${status}</Status>\n  <DetailedStatus>PENDING_TO_OPERATOR</DetailedStatus>\n </SMSMessage>\n</TwilioResponse>`;
    expect(await send(xml('queued'), 'application/xml')).toEqual({ ok: true, id: 'b6aa8f1b4b4a1b2c3d4e5f60' });
    expect(await send(xml('failed'), 'text/xml')).toEqual({ ok: false, reason: 'failed' });
    expect(await send(xml('failed-dnd'), 'application/xml')).toEqual({ ok: false, reason: 'failed_dnd' });
    // Neither form, or no id in it: not taken as accepted, and not as refused either. Exotel answered 2xx,
    // so it may have queued the SMS: uncertain, never sent again (and never reported as not sent).
    const unknown = { ok: false, reason: 'no_message_id', uncertain: true };
    expect(await send('<TwilioResponse><SMSMessage><Status>queued</Status></SMSMessage></TwilioResponse>', 'application/xml')).toEqual(unknown);
    expect(await send('Accepted', 'text/plain')).toEqual(unknown);
    expect(await send('', 'application/json')).toEqual(unknown);
    // An id that can't be one Kartha keeps (empty, spaces inside, over 100 characters, not text) is no id.
    for (const Sid of ['', '   ', 'two words', 'x'.repeat(101), 12345, null, { id: 'sms' }]) {
      expect(await send(JSON.stringify({ SMSMessage: { Sid, Status: 'queued' } }), 'application/json'), JSON.stringify(Sid)).toEqual(unknown);
    }
    expect(await send(JSON.stringify({ SMSMessage: { Sid: ' sms_padded ', Status: 'queued' } }), 'application/json')).toEqual({ ok: true, id: 'sms_padded' });
  });

  it('treats an HTTP error, a failed status or a missing id as not accepted', async () => {
    const http = new FakeExotel().failNext(new Response('{}', { status: 401 }));
    expect(await createExotelSender(smsConfig, http.fetch).sendCode('+919845012345', '111111')).toEqual({ ok: false, reason: 'http_401' });
    const failed = createExotelSender(smsConfig, async () => new Response(JSON.stringify({ SMSMessage: { Sid: 'abc', Status: 'failed' } }), { status: 200 }));
    expect(await failed.sendCode('+919845012345', '111111')).toEqual({ ok: false, reason: 'failed' });
    const dnd = createExotelSender(smsConfig, async () => new Response(JSON.stringify({ SMSMessage: { Sid: 'abc', Status: 'failed-dnd' } }), { status: 200 }));
    expect(await dnd.sendCode('+919845012345', '111111')).toEqual({ ok: false, reason: 'failed_dnd' });
    const noSid = createExotelSender(smsConfig, async () => new Response(JSON.stringify({ SMSMessage: {} }), { status: 200 }));
    expect(await noSid.sendCode('+919845012345', '111111')).toEqual({ ok: false, reason: 'no_message_id', uncertain: true });
  });

  it('classifies every answer by what it says about the SMS: refused, retryable (never reached Exotel), or uncertain (maybe queued)', async () => {
    const requests: RequestInit[] = [];
    const answering = (res: () => Response | Promise<Response>) =>
      createExotelSender(smsConfig, async (_input, init) => {
        requests.push(init ?? {});
        return res();
      }).sendCode('+919845012345', '111111');
    // Refused: a 4xx other than 429 (bad request, bad credentials, no such account) or a failed status. Never sent, so the code is dropped.
    for (const status of [400, 401, 403, 404, 422]) expect(await answering(() => new Response('{}', { status })), String(status)).toEqual({ ok: false, reason: `http_${status}` });
    // Retryable only when the request never reached Exotel: no address for its host (DNS), or the connection refused.
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'] as const) {
      expect(await answering(() => Promise.reject(connectionError(code))), code).toEqual({ ok: false, reason: 'no_connection', retryable: true });
    }
    // Maybe queued, so never sent again: a rate or throttle limit (429, 503: Exotel's documentation doesn't say
    // such a request wasn't processed), any other 5xx, a timeout, a connection lost mid-way, or a 2xx Kartha can't read.
    for (const status of [429, 500, 502, 503, 504]) expect(await answering(() => new Response('{}', { status })), String(status)).toEqual({ ok: false, reason: `http_${status}`, uncertain: true });
    expect(await answering(() => Promise.reject(timeoutError()))).toEqual({ ok: false, reason: 'timeout', uncertain: true });
    expect(await answering(() => Promise.reject(connectionError('ECONNRESET')))).toEqual({ ok: false, reason: 'network_error', uncertain: true });
    for (const status of [200, 201, 202]) {
      expect(await answering(() => new Response('<html>Service unavailable</html>', { status, headers: { 'content-type': 'text/html' } })), String(status)).toEqual({ ok: false, reason: 'no_message_id', uncertain: true });
    }
    // A redirect is never followed and never taken as sent or as refused: a server may answer a POST it has
    // already processed with one.
    for (const status of [301, 302, 303, 307, 308]) {
      expect(await answering(() => new Response(null, { status, headers: { location: 'https://elsewhere.example/Sms/send' } })), String(status)).toEqual({ ok: false, reason: `http_${status}`, uncertain: true });
    }
    // How a fetch that hides a redirect's status reports it.
    const hidden = { ok: false, status: 0, type: 'opaqueredirect', text: async () => '' } as unknown as Response;
    expect(await answering(() => hidden)).toEqual({ ok: false, reason: 'http_redirect', uncertain: true });
    expect(requests.length).toBeGreaterThan(20);
    expect(requests.every((init) => init.redirect === 'manual')).toBe(true);
  });

  it('never follows a redirect, so the SMS is never posted twice or to another address', async () => {
    const asked: string[] = [];
    const network: typeof fetch = async (input, init) => {
      asked.push(String(input));
      // What a fetch that follows redirects would be told to do next; one that doesn't follow just returns this.
      expect(init?.redirect).toBe('manual');
      return new Response(null, { status: 307, headers: { location: 'https://api.exotel.com/v1/Accounts/kartha_test/Sms/send.json' } });
    };
    const booking = createBookingSmsSender(TEST_NOTIFY_CONFIG.bookingSms!, network);
    expect(await booking.send('+919845012345', 'x')).toEqual({ ok: false, reason: 'http_307', uncertain: true });
    expect(asked).toEqual(['https://api.exotel.com/v1/Accounts/kartha_test/Sms/send']);
  });

  it('lets no test reach the real network: every request goes to a fake', async () => {
    await expect(globalThis.fetch('https://api.exotel.com/v1/Accounts/x/Sms/send')).rejects.toThrow(/real network request \(api\.exotel\.com\)/);
  });
});

describe('booking SMS', () => {
  const config = TEST_NOTIFY_CONFIG.bookingSms!;
  const values = { token: '21', doctor: 'Dr. Ramesh Kumar', clinic: 'Harbour Clinic', date: 'Thu 15 Oct', time: '6:30-6:45 PM' };

  it('sends the five-variable text with the template id and the SmsType for its category, on the same Exotel account', async () => {
    const fake = new FakeExotel();
    expect(config.template).toBe(FIVE_TEMPLATE);
    const body = bookingSmsText(config, values)!;
    expect(body).toBe('Token 21 with Dr. Ramesh Kumar at Harbour Clinic is booked for Thu 15 Oct, 6:30-6:45 PM. Please come 10 minutes early. -Kartha');
    expect(await createBookingSmsSender(config, fake.fetch).send('+919845012345', body)).toEqual({ ok: true, id: expect.stringMatching(/^sms_test_/) });
    expect(Object.fromEntries(fake.sent[0].form)).toEqual({
      From: 'KARTHA',
      To: '+919845012345',
      Body: body,
      DltEntityId: '1101000000000000001',
      DltTemplateId: '1107000000000000002',
      SmsType: 'transactional', // Service Implicit
      Priority: 'normal', // not an OTP: Exotel's default priority
    });
    // A Service Explicit template goes as transactional_opt_in, Exotel's type for it.
    await createBookingSmsSender({ ...config, category: 'service_explicit', smsType: 'transactional_opt_in' }, fake.fetch).send('+919845012345', body);
    expect(fake.sent[1].form.get('SmsType')).toBe('transactional_opt_in');
  });

  it('fills the three-variable fallback: doctor and clinic in one variable, date and time in another', () => {
    const three = { message: THREE_VARIABLE_BOOKING_SMS_MESSAGE, template: taggedBookingTemplate(THREE_VARIABLE_BOOKING_SMS_MESSAGE) };
    expect(three.template).toBe(THREE_TEMPLATE);
    // The two names share the variable's 30 characters, each cut with a plain "..." when together they pass it.
    expect(bookingSmsText(three, { ...values, clinic: 'Harbour' })).toBe('Your appointment (Dr. Ramesh Kumar at Harbour) is confirmed for (Thu 15 Oct, 6:30-6:45 PM). Token 21. Please arrive 10 minutes early. -Kartha');
    expect(bookingSmsText(three, values)).toBe('Your appointment (Dr. Ramesh... at Harbour Cl...) is confirmed for (Thu 15 Oct, 6:30-6:45 PM). Token 21. Please arrive 10 minutes early. -Kartha');
    const long = bookingSmsParts(three, { ...values, doctor: 'Dr. Venkatasubramanian Ramachandran', clinic: 'Sri Lakshmi Venkateshwara Multispeciality Clinic' })!;
    expect(long.variables).toEqual([
      { tag: 'alphanumeric', value: 'Dr. Venkat... at Sri Lakshm...' },
      { tag: 'alphanumeric', value: 'Thu 15 Oct, 6:30-6:45 PM' },
      { tag: 'numeric', value: '21' },
    ]);
    expect(long.variables[0].value).toHaveLength(30);
    // A short doctor's name stays whole, and the clinic takes the rest of the room.
    expect(joinWithin('Dr. Rao', ' at ', 'Sri Lakshmi Venkateshwara Multispeciality Clinic', 30)).toBe('Dr. Rao at Sri Lakshmi Venk...');
  });

  it('cuts each value to 30 characters, whatever its tag (#alphanumeric# and {#var#} alike), in plain ASCII', () => {
    const clinic = 'The Very Long Named Multispeciality Clinic of Jayanagar';
    const tagged = bookingSmsParts(config, { ...values, clinic })!;
    expect(tagged.variables[2]).toEqual({ tag: 'alphanumeric', value: 'The Very Long Named Multisp...' });
    const untagged = bookingSmsParts({ message: DEFAULT_BOOKING_SMS_MESSAGE, template: UNTAGGED_TEMPLATE }, { ...values, clinic })!;
    expect(untagged.variables[2]).toEqual({ tag: 'var', value: 'The Very Long Named Multisp...' });
    for (const variable of [...tagged.variables, ...untagged.variables]) expect(fitsDltTag(variable.tag, variable.value), variable.value).toBe(true);
    expect(bookingSmsText(config, { ...values, clinic })).toMatch(/^[ -~]*$/);
  });

  it('writes names plain where nothing is lost, so the SMS stays plain text like its template', () => {
    const booking = { token: 7, appt_date: '2026-10-15', starts_at: zonedInstant('2026-10-15', 18 * 60 + 30, 'Asia/Kolkata'), timezone: 'Asia/Kolkata' };
    const text = confirmationSmsText(config, { ...booking, ends_at: zonedInstant('2026-10-15', 18 * 60 + 45, 'Asia/Kolkata'), doctor: 'Dr. Śrīnivās', clinic: 'D’Souza’s Smile–Care' });
    expect(text).toBe("Token 7 with Dr. Srinivas at D'Souza's Smile-Care is booked for Thu 15 Oct, 6:30-6:45 PM. Please come 10 minutes early. -Kartha");
    // A name in Kannada letters can't go as the plain-text template: no text, so no SMS and no promise of one.
    const kannada = { ...booking, ends_at: booking.starts_at, doctor: 'Dr. Ramesh Kumar', clinic: 'ಸನ್‌ರೈಸ್ ಕ್ಲಿನಿಕ್' };
    expect(confirmationSmsText(config, kannada)).toBeNull();
    // A Unicode template (none is registered today) would take it as it is.
    expect(confirmationSmsText({ message: 'ಟೋಕನ್ {token}, {clinic}', template: 'ಟೋಕನ್ {#numeric#}, {#alphanumeric#}' }, kannada)).toBe(`ಟೋಕನ್ 7, ${kannada.clinic}`);
  });
});

describe('DLT template rules', () => {
  it("reads TRAI's purpose tags (direction of 18 Nov 2025, Annexure-I), with #number# as another name for #numeric#", () => {
    expect(parseDltTemplate('Token {#number#} for {#alphanumeric#}. {#url#} {#urlott#} {#cbn#} {#email#} {#var#}')).toEqual({
      fixed: ['Token ', ' for ', '. ', ' ', ' ', ' ', ' ', ''],
      tags: ['number', 'alphanumeric', 'url', 'urlott', 'cbn', 'email', 'var'],
    });
    expect(parseDltTemplate('Token {#date#}')).toEqual({ unknownTag: 'date' });
  });

  it("checks each value against its tag's scrubbing rule: digits only for #numeric#; letters, numbers and special characters for #alphanumeric#; 30 characters at most for every tag", () => {
    expect(fitsDltTag('numeric', '18')).toBe(true);
    expect(fitsDltTag('number', '500')).toBe(true);
    for (const value of ['18A', '1 8', '18.', '-1', '']) expect(fitsDltTag('numeric', value), value).toBe(false);
    // TRAI's Annexure-I allows special characters in #alphanumeric#: spaces, commas, full stops, hyphens and more.
    for (const value of ["Dr. D'Souza", 'Thu 15 Oct, 6:15-6:30 PM', 'A&B Kids (Jayanagar)', 'x'.repeat(30)]) expect(fitsDltTag('alphanumeric', value), value).toBe(true);
    // Annexure-I would allow 40 in #alphanumeric#; Kartha keeps every value to the 30 Exotel's DLT guidance gives.
    expect(fitsDltTag('alphanumeric', 'x'.repeat(31))).toBe(false);
    expect([fitsDltTag('var', 'x'.repeat(30)), fitsDltTag('var', 'x'.repeat(31))]).toEqual([true, false]);
    expect([fitsDltTag('numeric', '1'.repeat(30)), fitsDltTag('numeric', '1'.repeat(31))]).toEqual([true, false]);
    // Kartha's SMS has no link, app link, callback number or email for those tags.
    for (const tag of ['url', 'urlott', 'cbn', 'email'] as const) expect(fitsDltTag(tag, 'Lakeview Clinic'), tag).toBe(false);
    expect(Object.values(DLT_TAG_MAX_CHARS).every((chars) => chars === 30)).toBe(true);
  });

  it("reads Exotel's own placeholders (%s for text, %d for digits) as the tags they stand for, and writes a template the way Exotel's copy must read", () => {
    const dlt = APPROVED_TEMPLATE.replace(' -Making', '\n-Making');
    const exotel = 'KARTHA AI: We are pleased to confirm your appointment at %s with %s. Your Token Number is %d. Appointment Date & Time: %s.\n-Making Every Visit Count.';
    const parsed = parseDltTemplate(dlt) as DltTemplate;
    expect(parsed.tags).toEqual(['alphanumeric', 'alphanumeric', 'numeric', 'alphanumeric']);
    // Exotel's copy (as saved in its SMS settings on 3 Dec 2026): the same fixed text, and the same tags in order.
    expect(parseDltTemplate(exotel)).toEqual(parsed);
    expect(exotelTemplateText(parsed)).toBe(exotel);
    expect([exotelPlaceholder('alphanumeric'), exotelPlaceholder('numeric'), exotelPlaceholder('number'), exotelPlaceholder('var'), exotelPlaceholder('url')]).toEqual(['%s', '%d', '%d', '{#var#}', null]);
    expect(exotelTemplateText(parseDltTemplate('Track {#url#}') as DltTemplate)).toBeNull();
  });

  it("names text copied from a web page, as Exotel's settings page shows a template, which can't be the approved text", () => {
    // What Exotel's SMS settings page showed on 3 Dec 2026, copied as text: entities, a tag and non-breaking spaces.
    expect(copiedTextProblem('Appointment Date &amp; Time: %s.')).toMatch(/HTML entity such as &amp;/);
    expect(copiedTextProblem('Time: %s.<br />\n-Making Every Visit Count.')).toMatch(/HTML tag such as <br \/>/);
    expect(copiedTextProblem('KARTHA\u{a0}AI: We are pleased')).toMatch(/non-breaking or zero-width space/);
    expect(copiedTextProblem('Zero\u{200b}width')).toMatch(/non-breaking or zero-width space/);
    // The approved text itself, with its "&" and a line break, is fine.
    expect(copiedTextProblem(APPROVED_TEMPLATE)).toBeNull();
    expect(copiedTextProblem(APPROVED_TEMPLATE.replace(' -Making', '\n-Making'))).toBeNull();
  });

  it('finds variables separated by spaces or punctuation alone (TRAI direction of 16 Feb 2023, 17(g))', () => {
    expect(joinedVariables(parseDltTemplate(FIVE_TEMPLATE) as DltTemplate)).toEqual([3]); // variables 4 and 5: "{date}, {time}"
    expect(joinedVariables(parseDltTemplate(THREE_TEMPLATE) as DltTemplate)).toEqual([]);
  });

  it('makes text plain only where nothing is lost', () => {
    expect(toPlainSms('Dr. Śrīnivās D’Souza – Café “Smile”… 6:30 PM')).toBe('Dr. Srinivas D\'Souza - Cafe "Smile"... 6:30 PM');
    expect(isPlainSms(toPlainSms('ಡಾ. ರಮೇಶ್'))).toBe(false);
    expect(isPlainSms(DEFAULT_BOOKING_SMS_MESSAGE)).toBe(true);
    expect(isPlainSms('Token `18`')).toBe(false); // GSM has no backtick
  });

  it('counts SMS parts as operators do: 160 plain characters, or 70 Unicode ones, and less each when split', () => {
    expect([160, 161, 306, 307].map((n) => smsParts('a'.repeat(n)))).toEqual([1, 2, 2, 3]);
    expect([80, 81].map((n) => smsParts('['.repeat(n)))).toEqual([1, 2]); // each takes two places
    expect([70, 71].map((n) => smsParts('ರ'.repeat(n)))).toEqual([1, 2]);
  });

  it('never fills a field with more than the template check counts on', () => {
    expect(String(MAX_TOKEN).length).toBeLessThanOrEqual(BOOKING_SMS_FIELD_CHARS.token!);
    let longestDate = 0;
    for (let day = 0; day < 366; day++) longestDate = Math.max(longestDate, shortDateLabel(addDays('2026-01-01', day)).length);
    expect(longestDate).toBe(BOOKING_SMS_FIELD_CHARS.date);
    let longestTime = 0;
    for (let start = 0; start < 24 * 60; start += 5) {
      for (const minutes of [5, 10, 15, 20, 30, 45, 60, 90, 120]) {
        const at = (m: number) => zonedInstant('2026-10-15', m, 'Asia/Kolkata');
        longestTime = Math.max(longestTime, slotLabel(at(start), at(start + minutes), 'Asia/Kolkata', '-').length);
      }
    }
    expect(longestTime).toBe(BOOKING_SMS_FIELD_CHARS.time);
    expect(BOOKING_SMS_FIELD_CHARS.date_time).toBe(longestDate + 2 + longestTime);
  });
});

describe('booking confirmation and keypad settings', () => {
  const load = (env: Record<string, string>) => {
    const problems: string[] = [];
    return { config: loadNotifyConfig((name) => env[name], problems), problems };
  };
  const account = { EXOTEL_ACCOUNT_SID: 'kartha_test', EXOTEL_API_KEY: 'exotel-key', EXOTEL_API_TOKEN: 'exotel-token', EXOTEL_SMS_FROM: 'KARTHA', EXOTEL_DLT_ENTITY_ID: '1101000000000000001' };
  const booking = {
    ...account,
    EXOTEL_DLT_BOOKING_TEMPLATE_ID: '1107000000000000002',
    EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: FIVE_TEMPLATE,
    EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: 'service_implicit',
  };
  const on = (changes: Record<string, string> = {}) => load({ ...booking, BOOKING_SMS_ENABLED: 'true', ...changes }).config;

  it('keeps booking SMS off until BOOKING_SMS_ENABLED is true, even with every setting in place', () => {
    const nothing = load({});
    expect(nothing.problems).toEqual([]);
    expect(nothing.config).toMatchObject({ bookingSms: null, bookingSmsEnabled: false, bookingSmsConfigured: false, problems: { bookingSms: [] } });
    expect(nothing.config.missing.bookingSms).toEqual(Object.keys(booking));

    const ready = load(booking);
    expect(ready.problems).toEqual([]);
    expect(ready.config).toMatchObject({ bookingSms: null, bookingSmsEnabled: false, bookingSmsConfigured: true, missing: { bookingSms: [] }, problems: { bookingSms: [] } });
    expect(load({ ...booking, BOOKING_SMS_ENABLED: 'false' }).config.bookingSms).toBeNull();
    // Switched on without the settings: still nothing to send with.
    expect(load({ BOOKING_SMS_ENABLED: 'true' }).config).toMatchObject({ bookingSms: null, bookingSmsEnabled: true, bookingSmsConfigured: false });
  });

  it('switches booking SMS on with BOOKING_SMS_ENABLED=true and every booking setting, without needing the code template', () => {
    const { config, problems } = load({ ...booking, BOOKING_SMS_ENABLED: 'TRUE' });
    expect(problems).toEqual([]);
    expect(config.sms).toBeNull();
    expect(config.bookingSms).toEqual({
      provider: 'exotel',
      accountSid: 'kartha_test',
      apiKey: 'exotel-key',
      apiToken: 'exotel-token',
      subdomain: 'api.exotel.com',
      from: 'KARTHA',
      dltEntityId: '1101000000000000001',
      dltTemplateId: '1107000000000000002',
      statusCallbackBase: null, // no APP_URL: no delivery reports
      template: FIVE_TEMPLATE,
      message: DEFAULT_BOOKING_SMS_MESSAGE,
      category: 'service_implicit',
      smsType: 'transactional',
      callStatus: 'exotel', // Exotel's Call Details says when the call has ended; always with the Exotel provider
    });
  });

  it('always learns that a call has ended from Exotel with the Exotel provider; only the local mock may use the offline stand-in', () => {
    expect(on().bookingSms).toMatchObject({ provider: 'exotel', callStatus: 'exotel' });
    expect(on({ BOOKING_SMS_CALL_STATUS: 'EXOTEL' }).bookingSms).toMatchObject({ callStatus: 'exotel' });
    const standIn = on({ BOOKING_SMS_CALL_STATUS: 'mock' });
    expect(standIn.bookingSms).toBeNull();
    expect(standIn.problems.bookingSms).toEqual([expect.stringMatching(/^BOOKING_SMS_CALL_STATUS=mock only goes with BOOKING_SMS_PROVIDER=mock/)]);
    expect(on({ BOOKING_SMS_CALL_STATUS: 'timer' })).toMatchObject({ bookingSms: null, problems: { bookingSms: ['BOOKING_SMS_CALL_STATUS must be one of: exotel, mock.'] } });

    // The mock provider (local development only): the offline stand-in by default, or Exotel's real Call
    // Details (read-only) for a local test call, which needs the account's SID, key and token.
    const mock = (env: Record<string, string>) => load({ BOOKING_SMS_PROVIDER: 'mock', BOOKING_SMS_ENABLED: 'true', ...env }).config;
    expect(mock({}).bookingSms).toMatchObject({ provider: 'mock', callStatus: 'mock', accountSid: 'mock', apiKey: '', apiToken: '' });
    expect(mock({ BOOKING_SMS_CALL_STATUS: 'exotel' })).toMatchObject({
      bookingSms: null,
      problems: { bookingSms: [expect.stringMatching(/^BOOKING_SMS_CALL_STATUS=exotel needs EXOTEL_ACCOUNT_SID, EXOTEL_API_KEY and EXOTEL_API_TOKEN/)] },
    });
    expect(mock({ BOOKING_SMS_CALL_STATUS: 'exotel', ...account }).bookingSms).toMatchObject({ provider: 'mock', callStatus: 'exotel', accountSid: 'kartha_test', apiKey: 'exotel-key', apiToken: 'exotel-token' });
  });

  it('keeps booking SMS off while the DLT category is unconfirmed, maps each category to its SmsType, and never sends it as promotional', () => {
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: '' })).toMatchObject({ bookingSms: null, bookingSmsConfigured: false, missing: { bookingSms: ['EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY'] } });
    const types = { transactional: 'transactional', service_implicit: 'transactional', SERVICE_IMPLICIT: 'transactional', service_explicit: 'transactional_opt_in' };
    for (const [category, smsType] of Object.entries(types)) {
      expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: category }).bookingSms, category).toMatchObject({ category: category.toLowerCase(), smsType });
    }
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: 'promotional' }).problems.bookingSms).toEqual([
      "EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY can't be promotional: a booking confirmation never goes as a promotional message.",
    ]);
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: 'service' }).problems.bookingSms).toEqual([expect.stringMatching(/^EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY must be the category the operator approved/)]);
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: 'constructor' }).bookingSms).toBeNull();
  });

  it('sends whichever built-in text the approved template matches: the five-variable one, or the three-variable fallback', () => {
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: FIVE_TEMPLATE }).bookingSms?.message).toBe(DEFAULT_BOOKING_SMS_MESSAGE);
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: UNTAGGED_TEMPLATE }).bookingSms?.message).toBe(DEFAULT_BOOKING_SMS_MESSAGE);
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: THREE_TEMPLATE }).bookingSms).toMatchObject({ message: THREE_VARIABLE_BOOKING_SMS_MESSAGE, template: THREE_TEMPLATE });
    // Other approved wording needs EXOTEL_BOOKING_SMS_MESSAGE, e.g. a word between the date and the time.
    const atTime = 'Token {token} with {doctor} at {clinic} is booked for {date} at {time}. Please come 10 minutes early. -Kartha';
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: taggedBookingTemplate(atTime) }).problems.bookingSms).toEqual([expect.stringMatching(/matches no built-in text/)]);
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: taggedBookingTemplate(atTime), EXOTEL_BOOKING_SMS_MESSAGE: atTime }).bookingSms?.message).toBe(atTime);
  });

  it('never switches the owner verification codes off: they need only their own settings', () => {
    for (const value of [undefined, 'false', 'maybe']) {
      const env: Record<string, string> = { ...account, EXOTEL_DLT_OTP_TEMPLATE_ID: '1107000000000000001' };
      if (value) env.BOOKING_SMS_ENABLED = value;
      const { config, problems } = load(env);
      expect(problems).toEqual([]);
      expect(config.sms).toMatchObject({ provider: 'exotel', from: 'KARTHA', dltTemplateId: '1107000000000000001' });
      expect(config.bookingSms).toBeNull();
    }
  });

  it('takes the sender ID the operator approved, exactly as registered, and refuses one with the prefix or suffix patients see', () => {
    for (const header of ['KARTHA', 'KRTHAX', 'Kartha', 'KARTHA1', 'ABCDEFGHIJK']) expect(on({ EXOTEL_SMS_FROM: header }).bookingSms?.from, header).toBe(header);
    const refused = (header: string) => on({ EXOTEL_SMS_FROM: header }).problems.bookingSms;
    expect(refused('JM-KARTHA-T')).toEqual([expect.stringMatching(/without the "XY-" prefix or the "-T", "-S", "-P" or "-G" suffix/)]);
    expect(refused('KARTHA-S')).toHaveLength(1);
    expect(refused('KAR THA')).toEqual([expect.stringMatching(/letters and digits, at most 11/)]);
    expect(refused('ABCDEFGHIJKL')).toHaveLength(1); // 12 characters: more than a header can have
  });

  it('refuses wrong booking SMS settings without stopping the app, naming each variable but never its value', () => {
    const wrong = {
      ...booking,
      BOOKING_SMS_ENABLED: 'true',
      EXOTEL_ACCOUNT_SID: 'kartha test',
      EXOTEL_API_TOKEN: '"pasted-with-quotes"',
      EXOTEL_SMS_FROM: 'JM-KARTHA-T',
      EXOTEL_DLT_ENTITY_ID: '<PE_ID>',
      EXOTEL_DLT_BOOKING_TEMPLATE_ID: 'pending-approval',
    };
    const { config, problems } = load(wrong);
    expect(problems).toEqual([]); // the app starts, and phone booking works without SMS
    expect(config).toMatchObject({ bookingSms: null, bookingSmsEnabled: true, bookingSmsConfigured: false });
    expect(config.problems.bookingSms.map((p) => p.split(' ')[0])).toEqual(['EXOTEL_ACCOUNT_SID', 'EXOTEL_API_TOKEN', 'EXOTEL_SMS_FROM', 'EXOTEL_DLT_ENTITY_ID', 'EXOTEL_DLT_BOOKING_TEMPLATE_ID']);
    for (const value of ['kartha test', 'pasted-with-quotes', 'JM-KARTHA-T', '<PE_ID>', 'pending-approval']) expect(JSON.stringify(config.problems)).not.toContain(value);

    // A switch that is neither true nor false leaves booking SMS off, and says so.
    const typo = load({ ...booking, BOOKING_SMS_ENABLED: 'yes' });
    expect(typo.problems).toEqual([]);
    expect(typo.config).toMatchObject({ bookingSms: null, bookingSmsEnabled: false, bookingSmsConfigured: true });
    expect(typo.config.problems.bookingSms).toEqual(['BOOKING_SMS_ENABLED must be true or false; anything else keeps booking SMS off.']);
  });

  it('sends only text that follows the approved template, character for character', () => {
    const refused = (template: string, text?: string) => on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: template, ...(text ? { EXOTEL_BOOKING_SMS_MESSAGE: text } : {}) }).problems.bookingSms;
    // Date and time in one variable (another way to fewer variables): together they never pass 30 characters.
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: 'Token {#numeric#} with {#var#} at {#var#} is booked for {#var#}. Please come 10 minutes early. -Kartha' }).bookingSms).not.toBeNull();

    const mismatch = [expect.stringMatching(/^EXOTEL_DLT_BOOKING_TEMPLATE_TEXT matches no built-in text/)];
    expect(refused(FIVE_TEMPLATE.replace('10 minutes', '10 mins'))).toEqual(mismatch);
    expect(refused(FIVE_TEMPLATE.replace(' -Kartha', '-Kartha'))).toEqual(mismatch); // spacing
    expect(refused(FIVE_TEMPLATE.replace('}, {', '} {'))).toEqual(mismatch); // punctuation
    expect(refused(FIVE_TEMPLATE.replace('Token', 'TOKEN'))).toEqual(mismatch); // capitals
    expect(refused(FIVE_TEMPLATE.replace('Token {#numeric#}', 'Token {#numeric#} {#alphanumeric#}'))).toEqual(mismatch); // a variable too many
    // A text of its own must line up too.
    expect(refused(FIVE_TEMPLATE, 'Token {token} with {doctor} at {clinic} on {date}, {time}. Please come 10 minutes early. -Kartha')).toEqual([
      expect.stringMatching(/^EXOTEL_DLT_BOOKING_TEMPLATE_TEXT doesn't line up with the booking text/),
    ]);
    // Wrong tags and joined names are named precisely.
    expect(refused(FIVE_TEMPLATE.replace('with {#alphanumeric#}', 'with {#numeric#}'))).toEqual(["EXOTEL_DLT_BOOKING_TEMPLATE_TEXT tags variable 2 as {#numeric#}, which {doctor} can't meet."]);
    expect(refused(FIVE_TEMPLATE.replace('at {#alphanumeric#}', 'at {#url#}'))).toEqual([expect.stringMatching(/variable 3 as \{#url#\}/)]);
    expect(refused(FIVE_TEMPLATE.replace('at {#alphanumeric#}', 'at {#clinic#}'))).toEqual([expect.stringMatching(/a variable tag Kartha doesn't know/)]);
    expect(refused('Token {#numeric#} with {#alphanumeric#} is booked for {#alphanumeric#}, {#alphanumeric#}. Please come 10 minutes early. -Kartha')).toEqual([
      expect.stringMatching(/puts \{doctor\} and \{clinic\} in variable 2, which can be longer than the 30 characters/),
    ]);
    // Only whitespace of another kind or length may differ, and only from a built-in text: a space missing or
    // added between words, or in the approved template's own text, doesn't follow it.
    expect(refused(APPROVED_TEMPLATE.replace(' -Making', '-Making'))).toEqual(mismatch);
    expect(refused(APPROVED_TEMPLATE.replace('Token Number', 'TokenNumber'))).toEqual(mismatch);
    expect(refused(APPROVED_TEMPLATE.replace('Date & Time', 'Date and Time'))).toEqual(mismatch); // the ampersand stays
    expect(refused(APPROVED_TEMPLATE.replace(' -Making', '\n-Making'), APPROVED_BOOKING_SMS_MESSAGE)).toEqual([
      expect.stringMatching(/^EXOTEL_DLT_BOOKING_TEMPLATE_TEXT doesn't line up with the booking text/),
    ]);
    // A wrong tag in the approved template is named, whitespace aside: the clinic's name can't be digits only.
    expect(refused(APPROVED_TEMPLATE.replace('appointment at {#alphanumeric#}', 'appointment at {#numeric#}').replace(' -Making', '\n-Making'))).toEqual([
      expect.stringMatching(/^EXOTEL_DLT_BOOKING_TEMPLATE_TEXT tags variable 1 as \{#numeric#\}, which \{clinic\} can't meet/),
    ]);
  });

  it("sends the approved KARTHA AI confirmation from the template alone: clinic, doctor, token, then date and time, each within 30 characters", () => {
    const values = { token: '18', doctor: 'Dr. Ramesh Kumar', clinic: 'Lakeview Clinic', date: 'Thu 15 Oct', time: '6:15-6:30 PM' };
    const sms = on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: APPROVED_TEMPLATE }).bookingSms!;
    expect(sms).toMatchObject({ message: APPROVED_BOOKING_SMS_MESSAGE, template: APPROVED_TEMPLATE });
    expect(bookingSmsText(sms, values)).toBe(
      'KARTHA AI: We are pleased to confirm your appointment at Lakeview Clinic with Dr. Ramesh Kumar. Your Token Number is 18. Appointment Date & Time: Thu 15 Oct, 6:15-6:30 PM. -Making Every Visit Count.',
    );
    expect(bookingSmsParts(sms, values)!.variables).toEqual([
      { tag: 'alphanumeric', value: 'Lakeview Clinic' },
      { tag: 'alphanumeric', value: 'Dr. Ramesh Kumar' },
      { tag: 'numeric', value: '18' },
      { tag: 'alphanumeric', value: 'Thu 15 Oct, 6:15-6:30 PM' },
    ]);

    // The longest values Kartha can send: each name cut to 30 characters, the token and the date and time whole.
    const longest = { token: String(MAX_TOKEN), doctor: 'Dr. Venkatasubramanian Ramachandran', clinic: 'Sri Lakshmi Venkateshwara Multispeciality Clinic', date: 'Wed 30 Sep', time: '11:45 AM-12:00 PM' };
    const long = bookingSmsParts(sms, longest)!;
    expect(long.variables.map((v) => v.value)).toEqual(['Sri Lakshmi Venkateshwara M...', 'Dr. Venkatasubramanian Rama...', '500', 'Wed 30 Sep, 11:45 AM-12:00 PM']);
    for (const variable of long.variables) {
      expect(variable.value.length, variable.value).toBeLessThanOrEqual(30);
      expect(fitsDltTag(variable.tag, variable.value), variable.value).toBe(true);
    }
    const text = bookingSmsText(sms, longest)!;
    expect(isPlainSms(text)).toBe(true);
    expect(smsParts(text)).toBe(2);

    // A line break where the wording has a space (as Exotel's copy has it) stays in the SMS: the fixed text
    // always comes from the approved template.
    const broken = APPROVED_TEMPLATE.replace(' -Making', '\n-Making');
    const withBreak = on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: broken }).bookingSms!;
    expect(withBreak.message).toBe(APPROVED_BOOKING_SMS_MESSAGE.replace(' -Making', '\n-Making'));
    expect(bookingSmsText(withBreak, values)).toBe(
      'KARTHA AI: We are pleased to confirm your appointment at Lakeview Clinic with Dr. Ramesh Kumar. Your Token Number is 18. Appointment Date & Time: Thu 15 Oct, 6:15-6:30 PM.\n-Making Every Visit Count.',
    );
    // Exotel's copy, with %s and %d, gives the same SMS.
    const exotelCopy = on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: exotelTemplateText(parseDltTemplate(broken) as DltTemplate)! }).bookingSms!;
    expect(bookingSmsText(exotelCopy, values)).toBe(bookingSmsText(withBreak, values));
    // The confirmation for a real booking: the date and time from the booking, on the clinic's clock.
    const booking = {
      token: 18,
      appt_date: '2026-10-15',
      starts_at: zonedInstant('2026-10-15', 18 * 60 + 15, 'Asia/Kolkata'),
      ends_at: zonedInstant('2026-10-15', 18 * 60 + 30, 'Asia/Kolkata'),
      timezone: 'Asia/Kolkata',
      doctor: 'Dr. Ramesh Kumar',
      clinic: 'Lakeview Clinic',
    };
    expect(confirmationSmsText(sms, booking)).toBe(bookingSmsText(sms, values));

    // Text copied from Exotel's settings page is refused, so booking SMS stays off and says why.
    const copied = 'KARTHA AI: We are pleased to confirm your appointment at %s with %s. Your Token Number is %d. Appointment Date &amp; Time: %s.<br />\n-Making Every Visit Count.';
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: copied })).toMatchObject({
      bookingSms: null,
      problems: { bookingSms: [expect.stringMatching(/^EXOTEL_DLT_BOOKING_TEMPLATE_TEXT has an HTML entity such as &amp; \(put & itself\), as a web page shows text/)] },
    });
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: APPROVED_TEMPLATE.replaceAll(' ', '\u{a0}') }).problems.bookingSms).toEqual([expect.stringMatching(/non-breaking or zero-width space/)]);
    expect(on({ EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: APPROVED_TEMPLATE, EXOTEL_BOOKING_SMS_MESSAGE: APPROVED_BOOKING_SMS_MESSAGE.replace('&', '&amp;') }).problems.bookingSms).toEqual([
      expect.stringMatching(/^EXOTEL_BOOKING_SMS_MESSAGE has an HTML entity/),
    ]);
  });

  it('reads no WhatsApp variable: one left in an environment switches nothing on and is never checked', () => {
    // Every variable the removed WhatsApp confirmations and the planned webhook used, some of them malformed.
    const oldWhatsApp = {
      WHATSAPP_ACCESS_TOKEN: 'EAAG-old-token',
      WHATSAPP_PHONE_NUMBER_ID: '+919845012345',
      WHATSAPP_BOOKING_TEMPLATE: 'Booking Confirmed',
      WHATSAPP_TEMPLATE_LANGUAGES: 'en,ta',
      WHATSAPP_GRAPH_VERSION: '24',
      WHATSAPP_APP_SECRET: 'old-app-secret',
      WHATSAPP_VERIFY_TOKEN: 'old-verify-token',
    };
    const smsOnly = load({ ...booking, BOOKING_SMS_ENABLED: 'true' });
    const withWhatsApp = load({ ...booking, BOOKING_SMS_ENABLED: 'true', ...oldWhatsApp });
    expect(withWhatsApp).toEqual(smsOnly);
    expect(withWhatsApp.problems).toEqual([]);
    expect(withWhatsApp.config.bookingSms).not.toBeNull();
    expect(Object.keys(withWhatsApp.config).sort()).toEqual(['bookingSms', 'bookingSmsConfigured', 'bookingSmsEnabled', 'email', 'missing', 'problems', 'sms', 'smsDailyLimit']);
    expect(Object.keys(withWhatsApp.config.missing).sort()).toEqual(['bookingSms', 'email', 'sms']);
    expect(Object.keys(createNotifier(withWhatsApp.config)).sort()).toEqual(['bookingSms', 'callStatus', 'email', 'sms']);
  });

  it('reports a malformed booking message as a booking SMS problem, without stopping the app', () => {
    // Each field at most once, and always {token}.
    for (const text of ['Booked {token} for {patient}', 'Your booking at {clinic} is confirmed', 'Token {token}, again {token}']) {
      const { config, problems } = load({ ...booking, BOOKING_SMS_ENABLED: 'true', EXOTEL_BOOKING_SMS_MESSAGE: text });
      expect(problems).toEqual([]);
      expect(config.bookingSms).toBeNull();
      expect(config.problems.bookingSms).toEqual([expect.stringMatching(/^EXOTEL_BOOKING_SMS_MESSAGE may use each of \{token\}/)]);
    }
  });

  it('checks the keypad secret and the voice settings: English en-IN-Wavenet-A at speed 0.92 and pitch -1, Kannada and Hindi Kore', () => {
    const voiceSettings = (env: Record<string, string>) => {
      const problems: string[] = [];
      return { config: loadBookingConfig((name) => env[name], problems), problems };
    };
    const key = 'g'.repeat(39);
    const google = { GOOGLE_TTS_API_KEY: key, APP_URL: 'https://kartha.example' };
    // Nothing set: no keypad menu, and English only (Exotel's text-to-speech).
    expect(voiceSettings({})).toEqual({ config: { exotelWebhookSecret: null, voice: null, voiceMissing: ['GOOGLE_TTS_API_KEY', 'APP_URL'] }, problems: [] });
    // The key and the site address: Google's voices for every language, audio served from APP_URL.
    expect(voiceSettings({ EXOTEL_WEBHOOK_SECRET: 'a'.repeat(40), GOOGLE_TTS_API_KEY: key, APP_URL: 'https://kartha.example/' }).config).toEqual({
      exotelWebhookSecret: 'a'.repeat(40),
      voice: {
        provider: 'google',
        apiKey: key,
        voices: { en: 'en-IN-Wavenet-A', kn: 'kn-IN-Chirp3-HD-Kore', hi: 'hi-IN-Chirp3-HD-Kore' },
        nameVoice: 'en-IN-Chirp3-HD-Kore',
        english: { speakingRate: 0.92, pitch: -1 },
        publicUrl: 'https://kartha.example',
      },
      voiceMissing: [],
    });
    // The English speed and pitch, as Netlify would hold them.
    expect(voiceSettings({ ...google, GOOGLE_TTS_RATE_EN: '0.92', GOOGLE_TTS_PITCH_EN: '-1.0' }).config.voice?.english).toEqual({ speakingRate: 0.92, pitch: -1 });
    expect(voiceSettings({ ...google, GOOGLE_TTS_RATE_EN: '1', GOOGLE_TTS_PITCH_EN: '+2.5' }).config.voice?.english).toEqual({ speakingRate: 1, pitch: 2.5 });
    // Without APP_URL Exotel has nowhere to fetch the audio from, so the voices stay off.
    expect(voiceSettings({ GOOGLE_TTS_API_KEY: key }).config).toMatchObject({ voice: null, voiceMissing: ['APP_URL'] });
    // Another voice per language, e.g. WaveNet; it must be a voice of that language.
    expect(voiceSettings({ ...google, GOOGLE_TTS_VOICE_KN: 'kn-IN-Wavenet-A' }).config.voice?.voices.kn).toBe('kn-IN-Wavenet-A');
    const bad = voiceSettings({
      EXOTEL_WEBHOOK_SECRET: 'short',
      GOOGLE_TTS_API_KEY: '"pasted with quotes"',
      GOOGLE_TTS_VOICE_HI: 'kn-IN-Wavenet-A',
      GOOGLE_TTS_VOICE_EN: 'en-US-Wavenet-A',
      GOOGLE_TTS_VOICE_NAMES: 'kn-IN-Chirp3-HD-Kore',
      GOOGLE_TTS_RATE_EN: 'fast',
      GOOGLE_TTS_PITCH_EN: '-25',
    });
    expect(bad.problems).toHaveLength(7);
    expect(bad.problems.join(' ')).toMatch(/EXOTEL_WEBHOOK_SECRET.*GOOGLE_TTS_API_KEY.*GOOGLE_TTS_VOICE_EN.*GOOGLE_TTS_VOICE_HI.*GOOGLE_TTS_VOICE_NAMES.*GOOGLE_TTS_RATE_EN.*GOOGLE_TTS_PITCH_EN/s);
    expect(bad.problems.join(' ')).not.toContain('pasted');
  });
});

describe('email and SMS settings', () => {
  const load = (env: Record<string, string>) => {
    const problems: string[] = [];
    return { config: loadNotifyConfig((name) => env[name], problems), problems };
  };
  const fullSms = {
    EXOTEL_ACCOUNT_SID: 'sid',
    EXOTEL_API_KEY: 'key',
    EXOTEL_API_TOKEN: 'token',
    EXOTEL_SMS_FROM: 'KARTHA',
    EXOTEL_DLT_ENTITY_ID: '1101',
    EXOTEL_DLT_OTP_TEMPLATE_ID: '1107',
  };

  it('leaves both channels off, naming what is missing, when nothing is set', () => {
    const { config, problems } = load({});
    expect(problems).toEqual([]);
    expect(config.email).toBeNull();
    expect(config.sms).toBeNull();
    expect(config.missing.email).toEqual(['RESEND_API_KEY', 'EMAIL_FROM', 'APP_URL']);
    expect(config.missing.sms).toEqual(Object.keys(fullSms));
    expect(config.smsDailyLimit).toBe(200);
  });

  it('switches each channel on only when all of its settings are present', () => {
    const partial = load({ RESEND_API_KEY: 're_x', ...fullSms, EXOTEL_DLT_OTP_TEMPLATE_ID: '' });
    expect(partial.config.email).toBeNull();
    expect(partial.config.missing.email).toEqual(['EMAIL_FROM', 'APP_URL']);
    expect(partial.config.sms).toBeNull();
    expect(partial.config.missing.sms).toEqual(['EXOTEL_DLT_OTP_TEMPLATE_ID']);

    const full = load({ RESEND_API_KEY: 're_x', EMAIL_FROM: 'Kartha <no-reply@notify.kartha.example>', APP_URL: 'https://kartha.example/', ...fullSms });
    expect(full.problems).toEqual([]);
    expect(full.config.email).toEqual({ provider: 'resend', apiKey: 're_x', from: 'Kartha <no-reply@notify.kartha.example>', replyTo: site.email, appUrl: 'https://kartha.example' });
    expect(full.config.sms).toMatchObject({ provider: 'exotel', subdomain: 'api.exotel.com', otpMessage: DEFAULT_OTP_MESSAGE });
  });

  it('rejects malformed values', () => {
    const { problems } = load({
      APP_URL: 'http://kartha.example',
      EMAIL_FROM: 'not an address',
      EXOTEL_SUBDOMAIN: 'evil.example.com',
      EXOTEL_OTP_MESSAGE: 'Your code is ready',
      SMS_DAILY_LIMIT: 'lots',
    });
    expect(problems).toHaveLength(5);
    expect(problems.join(' ')).toMatch(/APP_URL.*EMAIL_FROM.*EXOTEL_SUBDOMAIN.*EXOTEL_OTP_MESSAGE.*SMS_DAILY_LIMIT/s);
  });

  it('allows plain http only for localhost', () => {
    expect(load({ APP_URL: 'http://localhost:4321' }).problems).toEqual([]);
    expect(load({ APP_URL: 'https://deploy-preview-3--kartha-example.netlify.app' }).problems).toEqual([]);
  });
});

describe('booking SMS readiness check (npm run sms:check)', () => {
  const check = (vars: Record<string, string>) => bookingSmsReadiness((name) => vars[name]);
  const text = (report: BookingSmsReadiness) => report.lines.map((line) => `${line.level} ${line.text}`).join('\n');
  const secrets = { EXOTEL_ACCOUNT_SID: 'acct_sid_never_shown', EXOTEL_API_KEY: 'key-never-shown-1234', EXOTEL_API_TOKEN: 'token-never-shown-5678' };
  const settings = {
    ...secrets,
    EXOTEL_SMS_FROM: 'KARTHA',
    EXOTEL_DLT_ENTITY_ID: '1101000000000000001',
    EXOTEL_DLT_BOOKING_TEMPLATE_ID: '1107000000000000002',
    EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: FIVE_TEMPLATE,
    EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: 'service_implicit',
  };

  it('says SMS is not ready while the settings are missing: every missing setting, the approved template and both proposals', () => {
    const report = check({});
    expect(report).toMatchObject({ ready: false, enabled: false });
    const out = text(report);
    for (const name of Object.keys(settings)) expect(out).toContain(`error ${name} is not set.`);
    expect(out).toContain(`info Not set. The approved booking template (four variables), with any line break the DLT portal's text has: "${APPROVED_TEMPLATE}"`);
    expect(out).toContain(`Kartha's earlier proposals, still supported: five variables, "${FIVE_TEMPLATE}", and three, "${THREE_TEMPLATE}".`);
    expect(out).toMatch(/^info The category stays unset until Jio and Exotel confirm it in writing/m);
    expect(out).toMatch(/^error Not ready/m);
    expect(out).toMatch(/^info Nothing was sent, and no network request was made\.$/m);
  });

  it('is ready with every setting valid, and shows the DLT ids and category but never the Exotel account SID, key or token', () => {
    const report = check(settings);
    expect(report).toMatchObject({ ready: true, enabled: false });
    const out = text(report);
    expect(out).not.toMatch(/^error /m);
    expect(out).toContain('ok Sender ID (EXOTEL_SMS_FROM): KARTHA, sent to Exotel exactly as set.');
    expect(out).toContain('ok DLT entity (PE) ID (EXOTEL_DLT_ENTITY_ID): 1101000000000000001.');
    expect(out).toContain('ok Category (EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY): Service Implicit, sent to Exotel as SmsType=transactional.');
    expect(out).toContain('ok The text Kartha sends follows the approved template');
    expect(out).toContain('ok Ready to switch on with BOOKING_SMS_ENABLED=true');
    for (const secret of Object.values(secrets)) expect(out).not.toContain(secret);
    expect(text(check({ ...settings, BOOKING_SMS_ENABLED: 'true' }))).toContain('ok Ready and switched on');
  });

  it("applies TRAI's rules to the five-variable template: an exception for more than three, at least 30% fixed text, no variables joined by punctuation", () => {
    const out = text(check(settings));
    expect(out).toMatch(/^warn 5 variables\. More than three are allowed only "in special circumstances and on requisition with reasons and proper justification from Principal Entity"/m);
    expect(out).toMatch(/approval is the operator's decision\. The justification is in docs\/INTEGRATIONS\.md/);
    expect(out).toMatch(/^ok Fixed text is 57% of a typical booking SMS and 44% of the longest Kartha can send: above the minimum of 30% fixed content/m);
    expect(out).toMatch(/^warn Variables 4 and 5 are separated only by ", "/m);
    expect(out).toMatch(/^ok Every variable has a purpose tag/m);
    // 43% variable text is not a TRAI violation: Jio's own 30% guidance is information only.
    expect(out).not.toMatch(/^(warn|error) .*variable part/m);
    expect(out).toMatch(/^info Jio's Code of Practice v1\.6 \(III\.3\.B\(b\)\(i\)\) also expects .* here the variable part is 43%/m);
    expect(out).toMatch(/^info The longest values: ".*" \(162 characters, plain text, 2 SMS parts\)\.$/m);
    expect(out).toMatch(/^ok Every value meets its tag's rule \(\{#numeric#\} at most 30, \{#alphanumeric#\} at most 30\): 3, 30, 30, 10 and 17 characters\.$/m);
  });

  it('needs no exception for the three-variable fallback, and fits it in one SMS', () => {
    const report = check({ ...settings, EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: THREE_TEMPLATE });
    expect(report.ready).toBe(true);
    const out = text(report);
    expect(out).toContain('Text Kartha sends (the three-variable built-in text)');
    expect(out).toMatch(/^ok 3 variables: within three, so no exception is needed\.$/m);
    expect(out).not.toMatch(/separated only by/);
    expect(out).toMatch(/^info Fixed text is 61% of a typical booking SMS and 59% of the longest Kartha can send\.$/m);
    expect(out).toMatch(/^info The longest values: "Your appointment \(Dr\. Venkat\.\.\. at Sri Lakshm\.\.\.\) .*" \(150 characters, plain text, 1 SMS part\)\.$/m);
  });

  it("maps the approved KARTHA AI confirmation's four variables to Exotel's placeholders, each value within 30 characters", () => {
    const report = check({ ...settings, EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: APPROVED_TEMPLATE.replace(' -Making', '\n-Making') });
    expect(report.ready).toBe(true);
    const out = text(report);
    expect(out).toContain('Text Kartha sends (the approved KARTHA AI confirmation, built in)');
    expect(out).toMatch(/^info Variable 1: \{#alphanumeric#\} \(%s in Exotel's copy\) holds the clinic's name: at most 30 characters \(the longest sample has 30\)\.$/m);
    expect(out).toMatch(/^info Variable 2: \{#alphanumeric#\} \(%s in Exotel's copy\) holds the doctor's name: at most 30 characters \(the longest sample has 30\)\.$/m);
    expect(out).toMatch(/^info Variable 3: \{#numeric#\} \(%d in Exotel's copy\) holds the token number \(digits only\): at most 30 characters \(the longest sample has 3\)\.$/m);
    expect(out).toMatch(/^info Variable 4: \{#alphanumeric#\} \(%s in Exotel's copy\) holds the date and time: at most 30 characters \(the longest sample has 29\)\.$/m);
    const exotelCopy = 'KARTHA AI: We are pleased to confirm your appointment at %s with %s. Your Token Number is %d. Appointment Date & Time: %s.\n-Making Every Visit Count.';
    expect(out).toContain(`info Exotel's SMS settings must hold the same template, with Exotel's placeholders in place of the tags: ${JSON.stringify(exotelCopy)}.`);
    expect(out).toMatch(/^info The approved template has a line break \(".\\n-Making Every Visit Count\."\), and the SMS keeps it/m);
    expect(out).toMatch(/^ok Every value meets its tag's rule \(\{#alphanumeric#\} at most 30, \{#numeric#\} at most 30\): 30, 30, 3 and 29 characters\.$/m);
    // The approved template keeps its space in the other form, and the check then says nothing about a line break.
    const spaced = text(check({ ...settings, EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: APPROVED_TEMPLATE }));
    expect(spaced).toMatch(/^ok Ready to switch on/m);
    expect(spaced).not.toMatch(/line break \(/);
  });

  it('warns about untagged variables, Service Explicit and an id of an unusual length, and refuses a text that does not follow the approved template', () => {
    const legacy = text(check({ ...settings, EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: UNTAGGED_TEMPLATE, EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY: 'service_explicit' }));
    expect(legacy).toMatch(/^warn Uses \{#var#\}\. Since TRAI's direction of 18 Nov 2025 every variable must carry a purpose tag/m);
    expect(legacy).toMatch(/^warn Service Explicit messages need each patient's explicit consent/m);

    const report = check({ ...settings, EXOTEL_DLT_ENTITY_ID: '1101', EXOTEL_DLT_BOOKING_TEMPLATE_TEXT: FIVE_TEMPLATE.replace('10 minutes', '10 mins') });
    expect(report.ready).toBe(false);
    const out = text(report);
    expect(out).toMatch(/^error EXOTEL_DLT_BOOKING_TEMPLATE_TEXT matches no built-in text/m);
    // No text is chosen, so the check names none (not the five-variable default, which wouldn't go).
    expect(out).toContain('info Text Kartha sends: none until the template problem above is fixed.');
    expect(out).not.toContain('Text Kartha sends (');
    expect(out).toMatch(/^warn DLT entity \(PE\) ID \(EXOTEL_DLT_ENTITY_ID\): 1101 has 4 digits/m);
    expect(out).toMatch(/^error Not ready/m);
  });
});
