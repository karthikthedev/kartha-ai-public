import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.ts';
import { DEFAULT_OTP_MESSAGE } from '../src/server/config.ts';
import { Browser, createTestApp, type TestApp } from './helpers/app.ts';
import { connectionError } from './helpers/fake-notify.ts';

/**
 * Owner mobile numbers (verified with an SMS code) and the forgot-email flow they enable. SMS goes
 * through the real Exotel adapter to a scripted fake (tests/helpers/fake-notify.ts).
 */
let app: TestApp;
let clock = new Date('2026-10-13T10:00:00Z');
const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));

beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
});
afterAll(async () => {
  await app?.stop();
});

/** The password Browser.signUpWithBusiness uses. */
const PASSWORD = 'long-enough-password';

async function owner(email: string) {
  const browser = app.browser();
  await browser.signUpWithBusiness(email);
  return browser;
}

/** Signs up an owner and verifies `phone` (10 digits) on their account. */
async function ownerWithPhone(email: string, phone: string) {
  const browser = await owner(email);
  expect((await browser.post('/api/account/phone', { phone, currentPassword: PASSWORD })).status).toBe(202);
  expect((await browser.post('/api/account/phone/verify', { code: app.sms.lastCode(`+91${phone}`) })).status).toBe(200);
  await app.settle();
  return browser;
}

/** Asks for a forgot-email code and runs the work deferred past the answer (the lookup and the SMS). */
const forgotEmail = async (phone: string) => {
  const res = await app.browser().post('/api/auth/email/forgot', { phone });
  await app.settle();
  return res;
};
const lookUp = async (phone: string, code: string) => {
  const res = await app.browser().post('/api/auth/email/verify', { phone, code });
  await app.settle();
  return res;
};
const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

describe('verifying an owner mobile number', () => {
  it('texts a code through Exotel with the DLT details, and saves the number only after the right code', async () => {
    const browser = await owner('phone-1@example.com');
    const res = await browser.post('/api/account/phone', { phone: '98450 12345', currentPassword: PASSWORD });
    expect(res.status).toBe(202);
    expect(res.body.phone).toBe('+91 ••••••2345');

    const sms = app.sms.to('+919845012345')[0];
    expect(sms.url).toBe('https://api.exotel.com/v1/Accounts/kartha_test/Sms/send');
    expect(sms.headers.get('authorization')).toBe(`Basic ${Buffer.from('exotel-key:exotel-token').toString('base64')}`);
    expect(sms.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    const code = app.sms.lastCode('+919845012345');
    expect(Object.fromEntries(sms.form)).toEqual({
      From: 'KARTHA',
      To: '+919845012345',
      Body: DEFAULT_OTP_MESSAGE.replace('{code}', code),
      DltEntityId: '1101000000000000001',
      DltTemplateId: '1107000000000000001',
      SmsType: 'transactional',
      Priority: 'high',
    });

    expect((await browser.get('/api/auth/me')).body.user.phone).toBeNull();
    const stored = await app.t.db.query(`SELECT * FROM otp_challenges WHERE phone = '+919845012345'`);
    expect(JSON.stringify(stored.rows)).not.toContain(code);

    const ok = await browser.post('/api/account/phone/verify', { code });
    expect(ok.status).toBe(200);
    expect((await browser.get('/api/auth/me')).body.user).toMatchObject({ phone: '+919845012345', phoneVerifiedAt: expect.any(String) });
    expect((await browser.post('/api/account/phone/verify', { code })).status).toBe(400);
    await app.settle();
    expect(app.email.to('phone-1@example.com').at(-1)!.body.subject).toBe('A mobile number was added to your Kartha account');
  });

  it('needs the current password', async () => {
    const browser = await owner('phone-password@example.com');
    const res = await browser.post('/api/account/phone', { phone: '9845000002', currentPassword: 'not my password' });
    expect(res.status).toBe(403);
    expect(app.sms.to('+919845000002')).toHaveLength(0);
  });

  it('accepts only numbers shaped like Indian mobiles', async () => {
    const browser = await owner('phone-format@example.com');
    // A Mumbai landline, a US number and junk. (Some landlines, such as Bengaluru's 080 numbers, have the
    // same shape as mobiles; for those, the code simply never arrives, so the number is never saved.)
    for (const phone of ['022 2222 3333', '+1 415 555 0123', 'not a number']) {
      const res = await browser.post('/api/account/phone', { phone, currentPassword: PASSWORD });
      expect(res.status).toBe(400);
      expect(res.body.error.fields.phone).toBeDefined();
    }
  });

  it('locks a code after 5 wrong guesses, even if the right code follows', async () => {
    const browser = await owner('phone-guess@example.com');
    await browser.post('/api/account/phone', { phone: '9845000003', currentPassword: PASSWORD });
    const code = app.sms.lastCode('+919845000003');
    const messages = [];
    for (let i = 0; i < 5; i++) messages.push((await browser.post('/api/account/phone/verify', { code: wrongCode(code) })).body.error.message);
    expect(messages[0]).toContain('4 tries left');
    expect(messages[4]).toContain('cannot be tried again');
    const late = await browser.post('/api/account/phone/verify', { code });
    expect(late.status).toBe(400);
    expect((await browser.get('/api/auth/me')).body.user.phone).toBeNull();
  });

  it('expires a code after 10 minutes', async () => {
    const browser = await owner('phone-expiry@example.com');
    await browser.post('/api/account/phone', { phone: '9845000004', currentPassword: PASSWORD });
    const code = app.sms.lastCode('+919845000004');
    advance(11);
    expect((await browser.post('/api/account/phone/verify', { code })).status).toBe(400);
  });

  it('claims nothing when Exotel does not accept the SMS, and leaves no usable code', async () => {
    const browser = await owner('phone-provider@example.com');
    app.sms.failNext();
    const res = await browser.post('/api/account/phone', { phone: '9845000005', currentPassword: PASSWORD });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('sms_failed');
    expect(res.body.error.message).toContain('no code was sent');
    // The rejected SMS carried a code; it must not work.
    expect((await browser.post('/api/account/phone/verify', { code: app.sms.lastCode('+919845000005') })).status).toBe(400);
    expect((await browser.get('/api/auth/me')).body.user.phone).toBeNull();
  });

  it("keeps the code when Exotel's answer never comes or can't be read, and says so instead of claiming nothing was sent", async () => {
    const browser = await owner('phone-unconfirmed@example.com');
    // An Exotel server error, a timeout or an unreadable 2xx: Exotel may have sent the code all the same.
    app.sms.failNext(new Response('{}', { status: 500 }));
    const res = await browser.post('/api/account/phone', { phone: '9845000010', currentPassword: PASSWORD });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ phone: expect.any(String), expiresAt: expect.any(String), unconfirmed: true });
    // If it arrives, it works like any other code.
    expect((await browser.post('/api/account/phone/verify', { code: app.sms.lastCode('+919845000010') })).status).toBe(200);
    expect((await browser.get('/api/auth/me')).body.user.phone).toBe('+919845000010');
    await app.settle();
  });

  it("keeps the code as unconfirmed after a 429, a 503 or a redirect from Exotel too: none shows that Exotel took nothing", async () => {
    const answers = [
      { phone: '9845000013', answer: new Response('{}', { status: 429 }) },
      { phone: '9845000014', answer: new Response('{}', { status: 503 }) },
      { phone: '9845000015', answer: new Response(null, { status: 307, headers: { location: 'https://example.com/elsewhere' } }) },
    ];
    for (const { phone, answer } of answers) {
      const browser = await owner(`phone-unconfirmed-${phone}@example.com`);
      app.sms.failNext(answer);
      const res = await browser.post('/api/account/phone', { phone, currentPassword: PASSWORD });
      expect(res.status, phone).toBe(202);
      expect(res.body, phone).toEqual({ phone: expect.any(String), expiresAt: expect.any(String), unconfirmed: true });
      expect(app.sms.requestsTo(`+91${phone}`), phone).toHaveLength(1); // asked once, never again
      expect((await browser.post('/api/account/phone/verify', { code: app.sms.lastCode(`+91${phone}`) })).status, phone).toBe(200);
    }
    await app.settle();
  });

  it('claims nothing, and leaves no usable code, when the request certainly never reached Exotel (the connection refused)', async () => {
    const browser = await owner('phone-no-connection@example.com');
    app.sms.failNext(connectionError('ECONNREFUSED'));
    const res = await browser.post('/api/account/phone', { phone: '9845000016', currentPassword: PASSWORD });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('sms_failed');
    const [request] = app.sms.unreached.filter((m) => m.form.get('To') === '+919845000016');
    const code = /\b(\d{6})\b/.exec(request?.form.get('Body') ?? '')?.[1];
    expect(code).toMatch(/^\d{6}$/);
    expect((await browser.post('/api/account/phone/verify', { code })).status).toBe(400);
    expect((await browser.get('/api/auth/me')).body.user.phone).toBeNull();
  });

  it("cannot be completed with another owner's code", async () => {
    const ownerA = await owner('phone-owner-a@example.com');
    const ownerB = await owner('phone-owner-b@example.com');
    await ownerA.post('/api/account/phone', { phone: '9845000006', currentPassword: PASSWORD });
    await ownerB.post('/api/account/phone', { phone: '9845000007', currentPassword: PASSWORD });
    const codeOfA = app.sms.lastCode('+919845000006');
    const codeOfB = app.sms.lastCode('+919845000007');
    if (codeOfA !== codeOfB) expect((await ownerB.post('/api/account/phone/verify', { code: codeOfA })).status).toBe(400);
    expect((await ownerA.post('/api/account/phone/verify', { code: codeOfA })).status).toBe(200);
    expect((await ownerB.get('/api/auth/me')).body.user.phone).toBeNull();
  });

  it('can be removed with the current password, after which the number finds nothing', async () => {
    const browser = await ownerWithPhone('phone-remove@example.com', '9845000008');
    expect((await browser.post('/api/account/phone/remove', { currentPassword: 'wrong password!' })).status).toBe(403);
    expect((await browser.post('/api/account/phone/remove', { currentPassword: PASSWORD })).status).toBe(200);
    expect((await browser.get('/api/auth/me')).body.user.phone).toBeNull();
    const sent = app.sms.to('+919845000008').length;
    expect((await forgotEmail('9845000008')).status).toBe(202);
    expect(app.sms.to('+919845000008')).toHaveLength(sent);
  });

  it('is switched off without the Exotel settings', async () => {
    const handler = app.withConfig({ notify: { ...app.config.notify, sms: null, missing: { ...app.config.notify.missing, sms: ['EXOTEL_API_KEY'] } } });
    const browser = new Browser(handler, '198.51.100.30');
    await browser.signUpWithBusiness('phone-off@example.com');
    const res = await browser.post('/api/account/phone', { phone: '9845000009', currentPassword: PASSWORD });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('sms_not_configured');
  });
});

describe('forgot email', () => {
  it('texts a code only to a verified owner number, and answers the same either way', async () => {
    await ownerWithPhone('lookup@example.com', '9876500001');
    const before = app.sms.sent.length;
    const known = await forgotEmail('98765 00001');
    const unknown = await forgotEmail('98765 00009');
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(app.sms.sent.length).toBe(before + 1);
    expect(app.sms.to('+919876500009')).toHaveLength(0);
  });

  it('answers before looking up the number or contacting Exotel, for any number', async () => {
    await ownerWithPhone('deferred-lookup@example.com', '9876500020');
    for (const phone of ['9876500020', '9876500021']) {
      const before = app.sms.sent.length;
      const res = await app.browser().post('/api/auth/email/forgot', { phone });
      expect(res.status).toBe(202);
      expect(app.sms.sent.length).toBe(before);
      expect(app.pendingWork()).toBe(1);
      await app.settle();
    }
    expect(app.sms.to('+919876500021')).toHaveLength(0);
  });

  it('checks a code with the same database statements for an unknown number and a wrong code', async () => {
    await ownerWithPhone('same-check@example.com', '9876500022');
    await forgotEmail('9876500022');
    const code = app.sms.lastCode('+919876500022');
    const statementsFor = async (phone: string, ip: string) => {
      const seen: string[] = [];
      const counting = { ...app.deps.db, query: ((text: string, values?: unknown[]) => (seen.push(text), app.deps.db.query(text, values))) as typeof app.deps.db.query };
      const res = await new Browser(createApp({ ...app.deps, db: counting }), ip).post('/api/auth/email/verify', { phone, code: wrongCode(code) });
      expect(res.status).toBe(400);
      return { seen, body: res.body };
    };
    // The rate limiter prunes old windows on a random 2% of requests (ratelimit.ts): keep that extra statement out.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let known: Awaited<ReturnType<typeof statementsFor>>, unknown: typeof known;
    try {
      known = await statementsFor('9876500022', '198.51.100.40');
      unknown = await statementsFor('9876500023', '198.51.100.41');
    } finally {
      random.mockRestore();
    }
    expect(unknown.seen).toEqual(known.seen);
    expect(unknown.body).toEqual(known.body);
  });

  it('shows the login email after the right code, and changes nothing', async () => {
    await ownerWithPhone('show-me@example.com', '9876500002');
    await forgotEmail('9876500002');
    const res = await lookUp('9876500002', app.sms.lastCode('+919876500002'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ emails: ['show-me@example.com'] });
    // Showing the email is all it does: the password still works and nothing else changed.
    expect((await app.browser().post('/api/auth/login', { email: 'show-me@example.com', password: PASSWORD })).status).toBe(200);
    expect(app.email.to('show-me@example.com').at(-1)!.body.subject).toBe('Your Kartha login email was looked up');
    const events = await app.t.db.query(`SELECT e.event FROM account_events e JOIN users u ON u.id = e.user_id WHERE u.email = 'show-me@example.com'`);
    expect(events.rows.map((e) => e.event)).toContain('email_looked_up');
  });

  it('gives one answer for a wrong code, an unknown number and an expired code', async () => {
    await ownerWithPhone('one-answer@example.com', '9876500003');
    await forgotEmail('9876500003');
    const code = app.sms.lastCode('+919876500003');
    const wrong = await lookUp('9876500003', wrongCode(code));
    const unknownNumber = await lookUp('9876500099', code);
    expect(wrong.status).toBe(400);
    expect(unknownNumber.status).toBe(400);
    expect(unknownNumber.body).toEqual(wrong.body);
    advance(11);
    expect((await lookUp('9876500003', code)).body).toEqual(wrong.body);
  });

  it('locks a code after 5 wrong guesses', async () => {
    await ownerWithPhone('lookup-guess@example.com', '9876500004');
    await forgotEmail('9876500004');
    const code = app.sms.lastCode('+919876500004');
    for (let i = 0; i < 5; i++) expect((await lookUp('9876500004', wrongCode(code))).status).toBe(400);
    expect((await lookUp('9876500004', code)).status).toBe(400);
  });

  it('never texts a number that an owner has only started to verify', async () => {
    const browser = await owner('pending@example.com');
    await browser.post('/api/account/phone', { phone: '9876500005', currentPassword: PASSWORD });
    const sent = app.sms.to('+919876500005').length;
    expect((await forgotEmail('9876500005')).status).toBe(202);
    expect(app.sms.to('+919876500005')).toHaveLength(sent);
  });

  it('lists every account verified with the number', async () => {
    await ownerWithPhone('clinic-one@example.com', '9876500006');
    await ownerWithPhone('clinic-two@example.com', '9876500006');
    await forgotEmail('9876500006');
    const res = await lookUp('9876500006', app.sms.lastCode('+919876500006'));
    expect(res.body.emails).toEqual(['clinic-one@example.com', 'clinic-two@example.com']);
  });

  it('limits requests per number, whether or not it is registered', async () => {
    await ownerWithPhone('lookup-limit@example.com', '9876500007');
    for (const phone of ['9876500007', '9876500077']) {
      const statuses = [];
      for (let i = 0; i < 4; i++) statuses.push((await forgotEmail(phone)).status);
      expect(statuses).toEqual([202, 202, 202, 429]);
    }
  });

  it('answers the same and claims nothing when Exotel does not accept the SMS', async () => {
    await ownerWithPhone('lookup-provider@example.com', '9876500008');
    app.sms.failNext();
    expect((await forgotEmail('9876500008')).status).toBe(202);
    expect((await lookUp('9876500008', app.sms.lastCode('+919876500008'))).status).toBe(400);
  });

  it("keeps a lookup code usable when Exotel's answer can't be read, because the SMS may still arrive", async () => {
    await ownerWithPhone('lookup-unconfirmed@example.com', '9876500012');
    app.sms.failNext(new Response('', { status: 200 })); // accepted the request, but no message id
    expect((await forgotEmail('9876500012')).status).toBe(202);
    expect((await lookUp('9876500012', app.sms.lastCode('+919876500012'))).status).toBe(200);
  });

  it('is switched off without the Exotel settings, for every number', async () => {
    const handler = app.withConfig({ notify: { ...app.config.notify, sms: null, missing: { ...app.config.notify.missing, sms: ['EXOTEL_API_KEY'] } } });
    const known = await new Browser(handler, '198.51.100.31').post('/api/auth/email/forgot', { phone: '9876500001' });
    const unknown = await new Browser(handler, '198.51.100.32').post('/api/auth/email/forgot', { phone: '9876500098' });
    expect(known.status).toBe(503);
    expect(known.body.error.code).toBe('recovery_unavailable');
    expect(unknown.body).toEqual(known.body);
  });

  it('stops texting codes at the daily ceiling, without revealing it to a public request', async () => {
    advance(24 * 60); // a fresh daily window
    const handler = app.withConfig({ notify: { ...app.config.notify, smsDailyLimit: 1 } });
    const browser = new Browser(handler, '198.51.100.33');
    await browser.signUpWithBusiness('ceiling@example.com');
    expect((await browser.post('/api/account/phone', { phone: '9876500010', currentPassword: PASSWORD })).status).toBe(202);
    const second = await browser.post('/api/account/phone', { phone: '9876500011', currentPassword: PASSWORD });
    expect(second.status).toBe(429);
    // A public lookup for a verified number gets the usual answer, but no SMS goes out.
    const sent = app.sms.to('+919876500001').length;
    const lookup = await new Browser(handler, '198.51.100.34').post('/api/auth/email/forgot', { phone: '9876500001' });
    expect(lookup.status).toBe(202);
    await app.settle();
    expect(app.sms.to('+919876500001')).toHaveLength(sent);
  });
});
