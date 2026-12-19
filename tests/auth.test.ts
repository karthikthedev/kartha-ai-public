import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, createUnconfiguredApp } from '../src/server/app.ts';
import { loadConfig } from '../src/server/config.ts';
import type { Database } from '../src/server/db/client.ts';
import { hashPassword, keyedHash, verifyPassword } from '../src/server/security.ts';
import { Browser, createTestApp, SIGNUP_CODE, type TestApp } from './helpers/app.ts';

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp();
});
afterAll(async () => {
  await app?.stop();
});

const signupBody = (email: string, extra: Record<string, unknown> = {}) => ({
  name: 'Priya Sharma',
  email,
  password: 'correct horse battery',
  signupCode: SIGNUP_CODE,
  ...extra,
});

/** The test database, with `before` run ahead of each query the app makes outside a transaction. */
function intercepted(before: (sql: string) => Promise<void>): Database {
  const db = app.deps.db;
  return {
    query: (async (text: string, values?: unknown[]) => {
      await before(text);
      return db.query(text, values);
    }) as Database['query'],
    transaction: (fn) => db.transaction(fn),
    close: async () => {},
  };
}

/** The failed sign-ins on record for an account. */
async function failedAttempts(email: string): Promise<number> {
  const result = await app.t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM auth_attempts WHERE email_hash = $1 AND NOT succeeded`, [
    keyedHash(app.config.hashSecret, 'email', email),
  ]);
  return result.rows[0].n;
}

describe('sign-up', () => {
  it('is closed when no invite code is configured', async () => {
    const browser = new Browser(app.withConfig({ ownerSignupCode: null }), '198.51.100.1');
    const res = await browser.post('/api/auth/signup', signupBody('closed@example.com'));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('signup_closed');
  });

  it('rejects a wrong invite code', async () => {
    const res = await app.browser().post('/api/auth/signup', signupBody('wrong-code@example.com', { signupCode: 'not-the-code' }));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('invalid_signup_code');
  });

  it('validates fields', async () => {
    const res = await app.browser().post('/api/auth/signup', signupBody('not-an-email', { password: 'short' }));
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.error.fields)).toEqual(expect.arrayContaining(['email', 'password']));
  });

  it('creates an account, signs in with a secure session cookie, and stores only a password hash', async () => {
    const browser = app.browser();
    const res = await browser.post('/api/auth/signup', signupBody('Owner@Example.com'));
    expect(res.status).toBe(201);
    expect(res.body.user.email).toBe('owner@example.com');
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^kartha_session=[A-Za-z0-9_-]{43};/);
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/api']) expect(cookie).toContain(attribute);

    const me = await browser.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ user: { email: 'owner@example.com', name: 'Priya Sharma' }, business: null });

    const stored = await app.t.db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE email = 'owner@example.com'`);
    expect(stored.rows[0].password_hash).toMatch(/^scrypt\$/);
    expect(stored.rows[0].password_hash).not.toContain('correct horse');
    const sessions = await app.t.db.query<{ token_hash: string }>(`SELECT token_hash FROM sessions`);
    const token = browser.cookie!.split('=')[1];
    expect(sessions.rows.map((r) => r.token_hash)).not.toContain(token);
  });

  it('refuses a second account with the same email', async () => {
    await app.browser().post('/api/auth/signup', signupBody('dupe@example.com'));
    const res = await app.browser().post('/api/auth/signup', signupBody('DUPE@example.com'));
    expect(res.status).toBe(409);
  });
});

describe('sign-in and sign-out', () => {
  it('signs in with the right password only, and sign-out ends the session', async () => {
    await app.browser().post('/api/auth/signup', signupBody('login@example.com'));
    const browser = app.browser();
    expect((await browser.post('/api/auth/login', { email: 'login@example.com', password: 'wrong password!' })).status).toBe(401);
    expect((await browser.post('/api/auth/login', { email: 'nobody@example.com', password: 'whatever-it-is' })).status).toBe(401);
    const ok = await browser.post('/api/auth/login', { email: 'LOGIN@example.com', password: 'correct horse battery' });
    expect(ok.status).toBe(200);
    expect((await browser.get('/api/auth/me')).status).toBe(200);

    const stolenCookie = browser.cookie;
    const out = await browser.post('/api/auth/logout');
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await browser.get('/api/auth/me')).status).toBe(401);
    // The old token no longer works even if someone kept a copy.
    const replay = new Browser(app.handler, '203.0.113.99');
    replay.cookie = stolenCookie;
    expect((await replay.get('/api/auth/me')).status).toBe(401);
  });

  it('throttles repeated failed sign-ins for an account, even with the right password afterwards', async () => {
    await app.browser().post('/api/auth/signup', signupBody('throttle@example.com'));
    const attacker = app.browser();
    for (let i = 0; i < 8; i++) {
      expect((await attacker.post('/api/auth/login', { email: 'throttle@example.com', password: `guess-number-${i}` })).status).toBe(401);
    }
    const blocked = await app.browser().post('/api/auth/login', { email: 'throttle@example.com', password: 'correct horse battery' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('900');
  });

  it('holds an account to the same limit when the failed sign-ins all arrive at once', async () => {
    await app.browser().post('/api/auth/signup', signupBody('burst@example.com'));
    const attacker = app.browser();
    const statuses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => attacker.post('/api/auth/login', { email: 'burst@example.com', password: `guess-number-${i}` }).then((r) => r.status)),
    );
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(8);
    expect(statuses.filter((s) => s === 401 || s === 429)).toHaveLength(20);
    // Only the guesses actually checked stay recorded: a refused one takes its record back.
    const recorded = await app.t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM auth_attempts WHERE email_hash = $1 AND NOT succeeded`, [
      keyedHash(app.config.hashSecret, 'email', 'burst@example.com'),
    ]);
    expect(recorded.rows[0].n).toBe(statuses.filter((s) => s === 401).length);
  });

  it('refuses every guess of a burst whose attempts all count at the same moment (the old race, forced)', async () => {
    // Each sign-in's count of failures waits until every request of the burst has reached it. That is the
    // order that let every guess through when attempts were counted first and recorded later: all counted
    // nothing. Recorded first, each count now sees the whole burst, so none of the 12 reaches a password.
    await app.browser().post('/api/auth/signup', signupBody('lockstep@example.com'));
    const burst = 12;
    let waiting = 0;
    let release = () => {};
    const everyoneCounting = new Promise<void>((resolve) => (release = resolve));
    const db = intercepted(async (sql) => {
      if (!/count\(\*\)/.test(sql) || !/FROM auth_attempts/.test(sql)) return;
      if (++waiting === burst) release();
      await everyoneCounting;
    });
    const attacker = app.browser().use(createApp({ ...app.deps, db }));
    const statuses = await Promise.all(
      Array.from({ length: burst }, (_, i) => attacker.post('/api/auth/login', { email: 'lockstep@example.com', password: `guess-number-${i}` }).then((r) => r.status)),
    );
    expect(statuses).toEqual(Array(burst).fill(429));
    expect(await failedAttempts('lockstep@example.com')).toBe(0);
    // Refused attempts took their records back, so the account isn't locked: its owner still gets in.
    expect((await app.browser().post('/api/auth/login', { email: 'lockstep@example.com', password: 'correct horse battery' })).status).toBe(200);
  });

  it('never checks more than 8 guesses for one account, whatever order the database runs them in', async () => {
    // A seeded random order: every query on auth_attempts first waits some turns of the event loop, mostly a
    // few and now and then dozens, so the inserts, counts and deletes of 14 simultaneous guesses interleave
    // differently in each round: from all recorded before any is counted, to some running almost alone.
    let seed = 20261216;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    // (Not login's occasional clean-up of day-old rows, which comes by Math.random and would shift the sequence.)
    const db = intercepted(async (sql) => {
      if (!/auth_attempts/.test(sql) || /WHERE created_at </.test(sql)) return;
      for (let turns = Math.floor(random() * random() * 60); turns > 0; turns--) await new Promise((resolve) => setImmediate(resolve));
    });
    const handler = createApp({ ...app.deps, db });
    const checkedPerRound: number[] = [];
    for (let round = 0; round < 6; round++) {
      const email = `shuffle-${round}@example.com`;
      await app.browser().post('/api/auth/signup', signupBody(email));
      const attacker = app.browser().use(handler);
      const statuses = await Promise.all(
        Array.from({ length: 14 }, (_, i) => attacker.post('/api/auth/login', { email, password: `guess-number-${i}` }).then((r) => r.status)),
      );
      const checked = statuses.filter((s) => s === 401).length;
      checkedPerRound.push(checked);
      expect(checked).toBeLessThanOrEqual(8);
      expect(statuses.filter((s) => s === 429)).toHaveLength(14 - checked);
      // Exactly the checked guesses stay recorded, and the next guess is refused once they reach the limit.
      expect(await failedAttempts(email)).toBe(checked);
      expect((await attacker.post('/api/auth/login', { email, password: 'one-more-guess' })).status).toBe(checked >= 8 ? 429 : 401);
    }
    // The shuffle really did vary the order: not every round ended the same way.
    expect(new Set(checkedPerRound).size).toBeGreaterThan(1);
  });

  it('counts only failed sign-ins: a refused attempt or a right password adds none', async () => {
    await app.browser().post('/api/auth/signup', signupBody('counted@example.com'));
    const attacker = app.browser();
    for (let i = 0; i < 7; i++) expect((await attacker.post('/api/auth/login', { email: 'counted@example.com', password: `guess-number-${i}` })).status).toBe(401);
    expect((await app.browser().post('/api/auth/login', { email: 'counted@example.com', password: 'correct horse battery' })).status).toBe(200);
    expect((await attacker.post('/api/auth/login', { email: 'counted@example.com', password: 'guess-number-7' })).status).toBe(401);
    for (let i = 0; i < 3; i++) expect((await attacker.post('/api/auth/login', { email: 'counted@example.com', password: 'guess-again' })).status).toBe(429);
    const failures = await app.t.db.query<{ succeeded: boolean; n: number }>(
      `SELECT succeeded, count(*)::int AS n FROM auth_attempts WHERE email_hash = $1 GROUP BY succeeded ORDER BY succeeded`,
      [keyedHash(app.config.hashSecret, 'email', 'counted@example.com')],
    );
    expect(failures.rows).toEqual([
      { succeeded: false, n: 8 },
      { succeeded: true, n: 1 },
    ]);
  });

  it('requires a session for owner endpoints', async () => {
    const anonymous = app.browser();
    expect((await anonymous.get('/api/auth/me')).status).toBe(401);
    expect((await anonymous.get('/api/leads')).status).toBe(401);
    expect((await anonymous.get('/api/knowledge')).status).toBe(401);
    expect((await anonymous.patch('/api/business', { name: 'X' })).status).toBe(401);
  });
});

describe('request safety', () => {
  it('rejects state-changing requests from other sites', async () => {
    const browser = app.browser();
    const crossOrigin = await browser.call('POST', '/api/auth/login', { email: 'a@b.co', password: 'x' }, { origin: 'https://evil.example' });
    expect(crossOrigin.status).toBe(403);
    const crossSite = await browser.call('POST', '/api/auth/login', { email: 'a@b.co', password: 'x' }, { 'sec-fetch-site': 'cross-site' });
    expect(crossSite.status).toBe(403);
  });

  it('only accepts JSON bodies (blocks HTML form posts)', async () => {
    const res = await app.browser().call('POST', '/api/auth/login', undefined, { 'content-type': 'application/x-www-form-urlencoded' });
    expect(res.status).toBe(415);
  });

  it('treats a malformed session cookie as signed out and a malformed path as not found (never a 500)', async () => {
    const browser = app.browser();
    const badCookie = await browser.call('GET', '/api/auth/me', undefined, { cookie: 'kartha_session=%E0%A4%A' });
    expect(badCookie.status).toBe(401);
    const badPath = await browser.call('GET', '/api/conversations/%E0%A4%A');
    expect(badPath.status).toBe(404);
  });

  it('sends security headers on every API response, including errors', async () => {
    const res = await app.browser().get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
  });

  it('reports database and AI status on the health endpoint', async () => {
    const res = await app.browser().get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      database: 'ok',
      ai: { mode: 'claude', provider: 'anthropic', model: 'claude-opus-5-5' },
      notify: { email: { configured: true }, sms: { configured: true }, bookingSms: { enabled: true, configured: true } },
      booking: {
        keypadMenu: { configured: true },
        // Every prompt in Google's voices; English as en-IN-Wavenet-A, a little slower and lower (names and numbers only).
        voice: { configured: true, languages: ['en', 'kn', 'hi'], english: { voice: 'en-IN-Wavenet-A', languageCode: 'en-IN', speakingRate: 0.92, pitch: -1 } },
      },
    });
  });
});

describe('passwords', () => {
  it('hashes with a random salt and verifies', async () => {
    const a = await hashPassword('same password');
    const b = await hashPassword('same password');
    expect(a).not.toBe(b);
    expect(await verifyPassword('same password', a)).toBe(true);
    expect(await verifyPassword('other password', a)).toBe(false);
    expect(await verifyPassword('same password', 'garbage')).toBe(false);
  });
});

describe('configuration', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/db',
    KARTHA_HASH_SECRET: 'x'.repeat(40),
  };
  const load = (env: Record<string, string>) => loadConfig((name) => env[name]);

  it('defaults to Claude Opus 5.5 at low effort, and needs an API key for real AI', () => {
    const noKey = load(base);
    expect(noKey.ok && noKey.config.ai).toEqual({
      mode: 'not_configured',
      provider: 'anthropic',
      apiKey: null,
      model: 'claude-opus-5-5',
      effort: 'low',
      baseUrl: null,
      missing: 'ANTHROPIC_API_KEY',
    });
    const withKey = load({ ...base, ANTHROPIC_API_KEY: 'sk-test' });
    expect(withKey.ok && withKey.config.ai.mode).toBe('claude');
  });

  it('rejects model IDs that are not on the supported list', () => {
    const result = load({ ...base, ANTHROPIC_MODEL: 'claude-opus-5-5-20260401' });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.problems.join(' ')).toContain('ANTHROPIC_MODEL');
    expect(load({ ...base, ANTHROPIC_MODEL: 'claude-haiku-5-5' }).ok).toBe(true);
  });

  it('lists every missing setting without echoing values', () => {
    const result = load({ DATABASE_URL: 'mysql://secret-host', KARTHA_HASH_SECRET: 'short' });
    expect(result.ok).toBe(false);
    const problems = !result.ok ? result.problems.join('\n') : '';
    expect(problems).toContain('DATABASE_URL');
    expect(problems).toContain('KARTHA_HASH_SECRET');
    expect(problems).not.toContain('secret-host');
  });

  it('serves a 503 with the problems on /api/health when unconfigured', async () => {
    const handler = createUnconfiguredApp(['DATABASE_URL is not set.']);
    const health = await handler(new Request('http://x/api/health'));
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({ ok: false, problems: ['DATABASE_URL is not set.'] });
    expect((await handler(new Request('http://x/api/leads'))).status).toBe(503);
  });
});
