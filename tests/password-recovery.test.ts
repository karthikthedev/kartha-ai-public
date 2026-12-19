import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.ts';
import { loadNotifyConfig } from '../src/server/config.ts';
import { createNotifier } from '../src/server/notify/index.ts';
import { sha256 } from '../src/server/security.ts';
import { Browser, createTestApp, type TestApp } from './helpers/app.ts';
import { resetTokenFrom } from './helpers/fake-notify.ts';

/**
 * Forgot password (emailed single-use link), changing the password and signing out everywhere. Email
 * goes through the real Resend adapter to a scripted fake (tests/helpers/fake-notify.ts).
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
  const { businessId } = await browser.signUpWithBusiness(email);
  return { browser, businessId };
}

/** Asks for a reset link and runs the work deferred past the answer (the lookup and the email). */
const requestReset = async (email: string) => {
  const res = await app.browser().post('/api/auth/password/forgot', { email });
  await app.settle();
  return res;
};
const latestToken = (email: string) => resetTokenFrom(app.email.to(email).at(-1));
const reset = async (token: string, password = 'a brand new password') => {
  const res = await app.browser().post('/api/auth/password/reset', { token, password });
  await app.settle();
  return res;
};

describe('forgot password', () => {
  it('emails a single-use link to an existing account and stores only a hash of its token', async () => {
    await owner('reset-1@example.com');
    const res = await requestReset('Reset-1@Example.com');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ ok: true });

    const [mail] = app.email.to('reset-1@example.com');
    expect(mail.body.subject).toBe('Reset your Kartha password');
    expect(mail.body.from).toBe(app.config.notify.email!.from);
    expect(mail.body.text).toContain('https://kartha.test/app/reset-password#token=');
    const token = resetTokenFrom(mail);
    const stored = await app.t.db.query(
      `SELECT t.token_hash FROM password_reset_tokens t JOIN users u ON u.id = t.user_id WHERE u.email = 'reset-1@example.com'`,
    );
    expect(stored.rows).toEqual([{ token_hash: sha256(token) }]);
  });

  it('answers an unknown address exactly like a known one, and sends it nothing', async () => {
    await owner('known@example.com');
    const before = app.email.sent.length;
    const known = await requestReset('known@example.com');
    const unknown = await requestReset('nobody-here@example.com');
    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(app.email.sent.length).toBe(before + 1);
    expect(app.email.to('nobody-here@example.com')).toHaveLength(0);
  });

  it('answers before looking up the account or contacting Resend, for any address', async () => {
    await owner('deferred@example.com');
    for (const email of ['deferred@example.com', 'deferred-nobody@example.com']) {
      const before = app.email.sent.length;
      const res = await app.browser().post('/api/auth/password/forgot', { email });
      expect(res.status).toBe(202);
      // The lookup and the send happen after the answer, so neither can shape it.
      expect(app.email.sent.length).toBe(before);
      expect(app.pendingWork()).toBe(1);
      await app.settle();
    }
    expect(app.email.to('deferred@example.com')).toHaveLength(1);
    expect(app.email.to('deferred-nobody@example.com')).toHaveLength(0);
  });

  it('runs exactly the same database statements before answering, whether or not the account exists', async () => {
    await owner('same-work@example.com');
    const statementsFor = async (email: string, ip: string) => {
      const seen: string[] = [];
      const counting = { ...app.deps.db, query: ((text: string, values?: unknown[]) => (seen.push(text), app.deps.db.query(text, values))) as typeof app.deps.db.query };
      const res = await new Browser(createApp({ ...app.deps, db: counting }), ip).post('/api/auth/password/forgot', { email });
      expect(res.status).toBe(202);
      const beforeAnswer = [...seen];
      await app.settle();
      return beforeAnswer;
    };
    // The rate limiter prunes old windows on a random 2% of requests (ratelimit.ts): keep that extra statement out.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let known: string[], unknown: string[];
    try {
      known = await statementsFor('same-work@example.com', '198.51.100.20');
      unknown = await statementsFor('same-work-nobody@example.com', '198.51.100.21');
    } finally {
      random.mockRestore();
    }
    expect(unknown).toEqual(known);
    expect(known.join('\n')).not.toMatch(/FROM users/);
  });

  it('answers at once even when Resend hangs', async () => {
    await owner('hanging@example.com');
    const hanging = createNotifier(app.config.notify, () => new Promise<Response>(() => undefined));
    // Production-like scheduling: the deferred task really starts, and never finishes.
    const handler = createApp({ ...app.deps, notify: hanging, defer: (task) => void task() });
    const res = await new Browser(handler, '198.51.100.26').post('/api/auth/password/forgot', { email: 'hanging@example.com' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ ok: true });
  });

  it('limits requests per address, whether or not it has an account', async () => {
    await owner('limited@example.com');
    for (const email of ['limited@example.com', 'limited-nobody@example.com']) {
      const statuses = [];
      for (let i = 0; i < 4; i++) statuses.push((await requestReset(email)).status);
      expect(statuses).toEqual([202, 202, 202, 429]);
    }
  });

  it('gives the same answer when Resend does not accept the email, and records that it did not', async () => {
    await owner('provider-down@example.com');
    app.email.failNext();
    const res = await requestReset('provider-down@example.com');
    expect(res.status).toBe(202);
    const event = await app.t.db.query(
      `SELECT e.details FROM account_events e JOIN users u ON u.id = e.user_id
        WHERE u.email = 'provider-down@example.com' AND e.event = 'password_reset_requested'`,
    );
    expect(event.rows[0].details).toEqual({ email: 'not_accepted', reason: 'http_500_application_error' });
  });

  it('says it is unavailable, for every address, when email is not configured', async () => {
    const handler = app.withConfig({ notify: { ...app.config.notify, email: null, missing: { ...app.config.notify.missing, email: ['RESEND_API_KEY'] } } });
    await owner('no-email-config@example.com');
    const known = await new Browser(handler, '198.51.100.22').post('/api/auth/password/forgot', { email: 'no-email-config@example.com' });
    const unknown = await new Browser(handler, '198.51.100.23').post('/api/auth/password/forgot', { email: 'nobody-at-all@example.com' });
    expect(known.status).toBe(503);
    expect(known.body.error.code).toBe('recovery_unavailable');
    expect(unknown.body).toEqual(known.body);
    expect((await new Browser(handler, '198.51.100.24').get('/api/auth/recovery')).body).toEqual({ passwordReset: false, emailLookup: true });
    expect((await app.browser().get('/api/auth/recovery')).body).toEqual({ passwordReset: true, emailLookup: true });
  });

  it('names missing email settings on the health endpoint, never their values', async () => {
    const env: Record<string, string> = { RESEND_API_KEY: 're_live_value_never_shown' };
    const notify = loadNotifyConfig((name) => env[name], []);
    const res = await new Browser(app.withConfig({ notify }), '198.51.100.25').get('/api/health');
    expect(res.body.notify.email).toEqual({ configured: false, missing: ['EMAIL_FROM', 'APP_URL'] });
    expect(JSON.stringify(res.body)).not.toContain('re_live_value_never_shown');
  });
});

describe('resetting the password', () => {
  it('sets the new password on the same account, ends every session and keeps all business data', async () => {
    const { browser: signedIn, businessId } = await owner('keep-data@example.com');
    await signedIn.post('/api/knowledge', { kind: 'hours', title: 'Hours', content: 'Mon-Sat 10 am to 8 pm', approve: true });
    const userId = (await signedIn.get('/api/auth/me')).body.user.id;

    await requestReset('keep-data@example.com');
    const res = await reset(latestToken('keep-data@example.com'));
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await signedIn.get('/api/auth/me')).status).toBe(401);

    const fresh = app.browser();
    expect((await fresh.post('/api/auth/login', { email: 'keep-data@example.com', password: PASSWORD })).status).toBe(401);
    expect((await fresh.post('/api/auth/login', { email: 'keep-data@example.com', password: 'a brand new password' })).status).toBe(200);
    const me = (await fresh.get('/api/auth/me')).body;
    expect(me.user.id).toBe(userId);
    expect(me.business.id).toBe(businessId);
    expect((await fresh.get('/api/knowledge')).body.items).toHaveLength(1);
    expect(app.email.to('keep-data@example.com').at(-1)!.body.subject).toBe('Your Kartha password was changed');
  });

  it('accepts each link once', async () => {
    await owner('once@example.com');
    await requestReset('once@example.com');
    const token = latestToken('once@example.com');
    expect((await reset(token)).status).toBe(200);
    const again = await reset(token, 'yet another password');
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('invalid_token');
  });

  it('accepts only the newest link', async () => {
    await owner('newest@example.com');
    await requestReset('newest@example.com');
    const first = latestToken('newest@example.com');
    await requestReset('newest@example.com');
    const second = latestToken('newest@example.com');
    expect((await reset(first)).status).toBe(400);
    expect((await reset(second)).status).toBe(200);
  });

  it('rejects a link after 30 minutes', async () => {
    await owner('expired@example.com');
    await requestReset('expired@example.com');
    const token = latestToken('expired@example.com');
    advance(31);
    expect((await reset(token)).status).toBe(400);
  });

  it('rejects an unknown token the same way', async () => {
    const res = await reset('x'.repeat(43));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_token');
  });

  it('rejects a weak password without using up the link', async () => {
    await owner('weak@example.com');
    await requestReset('weak@example.com');
    const token = latestToken('weak@example.com');
    const weak = await reset(token, 'short');
    expect(weak.status).toBe(400);
    expect(weak.body.error.fields.password).toBeDefined();
    expect((await reset(token)).status).toBe(200);
  });

  it("never touches another owner's account", async () => {
    await owner('owner-a@example.com');
    const b = await owner('owner-b@example.com');
    await requestReset('owner-a@example.com');
    expect((await reset(latestToken('owner-a@example.com'), 'owner a new password')).status).toBe(200);
    expect((await b.browser.get('/api/auth/me')).status).toBe(200);
    expect((await app.browser().post('/api/auth/login', { email: 'owner-b@example.com', password: PASSWORD })).status).toBe(200);
  });

  it('lifts a sign-in lockout caused by earlier failed attempts', async () => {
    await owner('locked@example.com');
    const attacker = app.browser();
    for (let i = 0; i < 8; i++) await attacker.post('/api/auth/login', { email: 'locked@example.com', password: `guess number ${i}` });
    expect((await app.browser().post('/api/auth/login', { email: 'locked@example.com', password: PASSWORD })).status).toBe(429);
    await requestReset('locked@example.com');
    expect((await reset(latestToken('locked@example.com'))).status).toBe(200);
    expect((await app.browser().post('/api/auth/login', { email: 'locked@example.com', password: 'a brand new password' })).status).toBe(200);
  });

  it('keeps an audit trail without tokens or passwords', async () => {
    await owner('audited@example.com');
    await requestReset('audited@example.com');
    const token = latestToken('audited@example.com');
    await reset(token);
    const events = await app.t.db.query<{ event: string; actor: string; details: unknown }>(
      `SELECT e.event, e.actor, e.details FROM account_events e JOIN users u ON u.id = e.user_id WHERE u.email = 'audited@example.com' ORDER BY e.id`,
    );
    expect(events.rows.map((e) => [e.event, e.actor])).toEqual([
      ['password_reset_requested', 'public'],
      ['password_reset', 'public'],
    ]);
    const all = JSON.stringify(events.rows);
    expect(all).not.toContain(token);
    expect(all).not.toContain('a brand new password');
  });
});

describe('changing the password while signed in', () => {
  it('needs the current password', async () => {
    const { browser } = await owner('change-wrong@example.com');
    const res = await browser.post('/api/account/password', { currentPassword: 'not my password', newPassword: 'a different password' });
    expect(res.status).toBe(403);
    expect(res.body.error.fields.currentPassword).toBeDefined();
  });

  it('keeps this session, ends the others and cancels outstanding reset links', async () => {
    const { browser } = await owner('change@example.com');
    const otherDevice = app.browser();
    await otherDevice.post('/api/auth/login', { email: 'change@example.com', password: PASSWORD });
    await requestReset('change@example.com');
    const token = latestToken('change@example.com');

    const res = await browser.post('/api/account/password', { currentPassword: PASSWORD, newPassword: 'a changed password' });
    expect(res.status).toBe(200);
    expect((await browser.get('/api/auth/me')).status).toBe(200);
    expect((await otherDevice.get('/api/auth/me')).status).toBe(401);
    expect((await reset(token)).status).toBe(400);
    expect((await app.browser().post('/api/auth/login', { email: 'change@example.com', password: 'a changed password' })).status).toBe(200);
    await app.settle();
    expect(app.email.to('change@example.com').at(-1)!.body.text).toContain('every other device was signed out');
  });

  it('refuses a new password that is the same as the current one', async () => {
    const { browser } = await owner('same@example.com');
    const res = await browser.post('/api/account/password', { currentPassword: PASSWORD, newPassword: PASSWORD });
    expect(res.status).toBe(400);
    expect(res.body.error.fields.newPassword).toBeDefined();
  });
});

describe('signing out everywhere', () => {
  it('ends every session of the account, including this one', async () => {
    const { browser } = await owner('everywhere@example.com');
    const otherDevice = app.browser();
    await otherDevice.post('/api/auth/login', { email: 'everywhere@example.com', password: PASSWORD });
    const res = await browser.post('/api/account/sessions/revoke');
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await otherDevice.get('/api/auth/me')).status).toBe(401);
    const sessions = await app.t.db.query(`SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = 'everywhere@example.com'`);
    expect(sessions.rowCount).toBe(0);
  });

  it('needs a session', async () => {
    expect((await app.browser().post('/api/account/sessions/revoke')).status).toBe(401);
  });
});
