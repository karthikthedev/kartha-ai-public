import Anthropic from '@anthropic-ai/sdk';
import { mockFetch } from '../../src/server/ai/mock.ts';
import { createApp, type ApiHandler } from '../../src/server/app.ts';
import type { AppConfig } from '../../src/server/config.ts';
import type { AppDeps } from '../../src/server/context.ts';
import { createNotifier } from '../../src/server/notify/index.ts';
import { createGoogleSpeech } from '../../src/server/speech/google.ts';
import { startTestDatabase, type TestDatabase } from './database.ts';
import { FakeClaude } from './fake-claude.ts';
import { FakeExotel, FakeResend, notifyNetwork, TEST_NOTIFY_CONFIG } from './fake-notify.ts';
import { FakeGoogleTts, TEST_VOICE_CONFIG } from './fake-speech.ts';

/** The secret path segment of the Exotel URLs in tests. */
export const EXOTEL_SECRET = 'test-exotel-webhook-secret-0123456789abcdef';

export const SIGNUP_CODE = 'test-invite-code-123';
export const ORIGIN = 'http://kartha.test';

export type TestApp = {
  t: TestDatabase;
  fake: FakeClaude;
  /** What the app sent by email (Resend) and SMS (Exotel). */
  email: FakeResend;
  sms: FakeExotel;
  /** What the app asked Google to speak (Kannada and Hindi on the phone menu). */
  tts: FakeGoogleTts;
  config: AppConfig;
  deps: AppDeps;
  handler: ApiHandler;
  /** A fresh browser with its own cookie jar and IP address. */
  browser(ip?: string): Browser;
  /** A handler built with different settings, sharing the same database. */
  withConfig(changes: Omit<Partial<AppConfig>, 'ai'> & { ai?: Partial<AppConfig['ai']> }, ai?: 'fake' | 'mock' | 'none'): ApiHandler;
  /** How many tasks the app deferred past its responses (lookups, email and SMS sends) and hasn't run yet. */
  pendingWork(): number;
  /** Runs the deferred work, as Netlify would after the response. */
  settle(): Promise<void>;
  /** Every wait the app asked for (in ms), e.g. before sending an SMS again. Tests never really wait. */
  sleeps: number[];
  /** Runs during each of those waits, given its length (e.g. to change a booking meanwhile). */
  duringSleep: { run?: (ms: number) => Promise<void> };
  stop(): Promise<void>;
};

export type ApiResult = { status: number; body: any; headers: Headers };

export class Browser {
  cookie: string | undefined;
  private handler: ApiHandler;
  readonly ip: string;

  constructor(handler: ApiHandler, ip: string) {
    this.handler = handler;
    this.ip = ip;
  }

  use(handler: ApiHandler): this {
    this.handler = handler;
    return this;
  }

  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResult> {
    const init: RequestInit = { method, headers: { origin: ORIGIN, ...(this.cookie ? { cookie: this.cookie } : {}), ...headers } };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      (init.headers as Record<string, string>)['content-type'] ??= 'application/json';
    }
    const res = await this.handler(new Request(`${ORIGIN}${path}`, init), { clientIp: this.ip });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie?.startsWith('kartha_session=')) {
      const value = setCookie.split(';')[0];
      this.cookie = /Max-Age=0\b/.test(setCookie) ? undefined : value;
    }
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  get = (path: string) => this.call('GET', path);
  post = (path: string, body: unknown = {}) => this.call('POST', path, body);
  patch = (path: string, body: unknown) => this.call('PATCH', path, body);
  delete = (path: string) => this.call('DELETE', path);

  /** Signs up and onboards a business, returning its public chat key. */
  async signUpWithBusiness(email: string, businessName = 'Harbour Dental (test)'): Promise<{ businessId: string; publicKey: string }> {
    const signup = await this.post('/api/auth/signup', { name: 'Test Owner', email, password: 'long-enough-password', signupCode: SIGNUP_CODE });
    if (signup.status !== 201) throw new Error(`signup failed: ${JSON.stringify(signup.body)}`);
    const created = await this.post('/api/business', { name: businessName, category: 'clinic', city: 'Bengaluru' });
    if (created.status !== 201) throw new Error(`onboarding failed: ${JSON.stringify(created.body)}`);
    return { businessId: created.body.business.id, publicKey: created.body.business.publicKey };
  }
}

let ipCounter = 0;

export async function createTestApp(options: { now?: () => Date } = {}): Promise<TestApp> {
  const t = await startTestDatabase();
  const fake = new FakeClaude();
  const email = new FakeResend();
  const sms = new FakeExotel();
  const network = notifyNetwork(email, sms);
  const tts = new FakeGoogleTts();
  const deferred: (() => Promise<void>)[] = [];
  const sleeps: number[] = [];
  const duringSleep: { run?: (ms: number) => Promise<void> } = {};
  const config: AppConfig = {
    databaseUrl: t.url,
    databasePoolMax: 1,
    hashSecret: 'test-hash-secret-that-is-long-enough-0123456789',
    ownerSignupCode: SIGNUP_CODE,
    ai: { mode: 'claude', provider: 'anthropic', apiKey: 'test-key', model: 'claude-opus-5-5', effort: 'low', baseUrl: null, missing: null },
    chatDailyLimitPerBusiness: 500,
    notify: TEST_NOTIFY_CONFIG,
    booking: { exotelWebhookSecret: EXOTEL_SECRET, voice: TEST_VOICE_CONFIG, voiceMissing: [] },
  };
  const fakeClient = new Anthropic({ apiKey: 'test-key', fetch: fake.fetch, maxRetries: 0 });
  const speechFor = (c: AppConfig) => (c.booking.voice ? createGoogleSpeech(c.booking.voice, tts.fetch) : null);
  const deps: AppDeps = {
    db: t.db,
    config,
    anthropic: fakeClient,
    notify: createNotifier(config.notify, network),
    speech: speechFor(config),
    now: options.now ?? (() => new Date()),
    // Work deferred past the response is held until the test calls settle().
    defer: (task) => void deferred.push(task),
    sleep: async (ms) => {
      sleeps.push(ms);
      await duringSleep.run?.(ms);
    },
  };
  const handler = createApp(deps);
  return {
    t,
    fake,
    email,
    sms,
    tts,
    config,
    deps,
    handler,
    browser: (ip = `203.0.113.${(++ipCounter % 250) + 1}`) => new Browser(handler, ip),
    withConfig(changes, ai = 'fake') {
      const merged: AppConfig = { ...config, ...changes, ai: { ...config.ai, ...changes.ai } };
      const anthropic =
        ai === 'none' ? null : ai === 'mock' ? new Anthropic({ apiKey: 'mock', fetch: mockFetch, maxRetries: 0 }) : new Anthropic({ apiKey: 'test-key', fetch: fake.fetch, maxRetries: 0 });
      return createApp({ ...deps, config: merged, anthropic, notify: createNotifier(merged.notify, network), speech: speechFor(merged) });
    },
    pendingWork: () => deferred.length,
    sleeps,
    duringSleep,
    async settle() {
      while (deferred.length) await deferred.shift()!();
    },
    stop: () => t.stop(),
  };
}
