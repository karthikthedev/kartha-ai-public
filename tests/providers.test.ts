import Anthropic from '@anthropic-ai/sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAnthropicClient } from '../src/server/ai/client.ts';
import { createGeminiFetch, GEMINI_PARTS, toGeminiSchema } from '../src/server/ai/providers/gemini.ts';
import { RECEPTIONIST_TOOLS } from '../src/server/ai/tools.ts';
import { notices } from '../src/server/ai/turn.ts';
import { createApp, type ApiHandler } from '../src/server/app.ts';
import { loadAiConfig, loadConfig, type AiConfig } from '../src/server/config.ts';
import { Browser, createTestApp, type TestApp } from './helpers/app.ts';
import { FakeClaude, textReply, toolReply } from './helpers/fake-claude.ts';
import { FakeGemini, geminiCalls, geminiHttpError, geminiResponse, geminiText } from './helpers/fake-gemini.ts';

const GEMINI_KEY = 'gemini-test-key-0123456789';
const KIE_KEY = 'kie-test-key-0123456789';

// ---------- Configuration ----------

describe('provider selection', () => {
  const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db', KARTHA_HASH_SECRET: 'x'.repeat(40) };
  const load = (env: Record<string, string>) => {
    const merged: Record<string, string> = { ...base, ...env };
    return loadConfig((name) => merged[name]);
  };
  const ai = (env: Record<string, string>) => {
    const result = load(env);
    if (!result.ok) throw new Error(result.problems.join(' '));
    return result.config.ai;
  };
  const problems = (env: Record<string, string>) => {
    const result = load(env);
    return result.ok ? [] : result.problems;
  };

  it('keeps the earlier behaviour without AI_PROVIDER: KARTHA_AI_MODE=mock is the mock, otherwise Claude', () => {
    expect(ai({ KARTHA_AI_MODE: 'mock' })).toMatchObject({ mode: 'mock', provider: 'mock', missing: null });
    expect(ai({ ANTHROPIC_API_KEY: 'sk-test' })).toMatchObject({ mode: 'claude', provider: 'anthropic' });
  });

  it('runs the mock without any credentials', () => {
    expect(ai({ AI_PROVIDER: 'mock' })).toEqual({ mode: 'mock', provider: 'mock', apiKey: null, model: 'claude-opus-5-5', effort: 'low', baseUrl: null, missing: null });
  });

  it('selects Gemini with its own key and a supported model, defaulting to gemini-3.8-flash', () => {
    expect(ai({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: GEMINI_KEY })).toMatchObject({ mode: 'gemini', provider: 'gemini', apiKey: GEMINI_KEY, model: 'gemini-3.8-flash', missing: null });
    expect(ai({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: GEMINI_KEY, GEMINI_MODEL: 'gemini-3.5-flash-lite' }).model).toBe('gemini-3.5-flash-lite');
    expect(problems({ AI_PROVIDER: 'gemini', GEMINI_MODEL: 'gemini-pro-latest' }).join(' ')).toContain('GEMINI_MODEL is not a supported model ID');
  });

  it('selects KIE.ai with its key, a supported Claude model and an https base URL', () => {
    expect(ai({ AI_PROVIDER: 'kie', KIE_API_KEY: KIE_KEY })).toMatchObject({ mode: 'kie', provider: 'kie', model: 'claude-opus-5-5', baseUrl: 'https://api.kie.ai/anthropic' });
    expect(ai({ AI_PROVIDER: 'kie', KIE_API_KEY: KIE_KEY, KIE_MODEL: 'claude-haiku-5-5', KIE_BASE_URL: 'https://api.kie.ai/anthropic/' })).toMatchObject({
      model: 'claude-haiku-5-5',
      baseUrl: 'https://api.kie.ai/anthropic',
    });
    expect(problems({ AI_PROVIDER: 'kie', KIE_BASE_URL: 'http://api.kie.ai/anthropic' }).join(' ')).toContain('KIE_BASE_URL must be an https:// URL');
    expect(problems({ AI_PROVIDER: 'kie', KIE_MODEL: 'gpt-6-sol' }).join(' ')).toContain('KIE_MODEL is not a supported model ID');
  });

  it('only requires and validates the selected provider’s settings', () => {
    expect(ai({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: GEMINI_KEY, ANTHROPIC_MODEL: 'not-a-model', KIE_BASE_URL: 'nonsense' }).mode).toBe('gemini');
    expect(ai({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test', GEMINI_MODEL: 'nonsense' }).mode).toBe('claude');
  });

  it('lets AI_PROVIDER win over the older KARTHA_AI_MODE', () => {
    expect(ai({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: GEMINI_KEY, KARTHA_AI_MODE: 'mock' }).mode).toBe('gemini');
  });

  it('names a missing key without failing startup, and rejects unknown providers', () => {
    expect(ai({ AI_PROVIDER: 'gemini' })).toMatchObject({ mode: 'not_configured', provider: 'gemini', apiKey: null, missing: 'GEMINI_API_KEY' });
    expect(ai({ AI_PROVIDER: 'kie' })).toMatchObject({ mode: 'not_configured', missing: 'KIE_API_KEY' });
    expect(problems({ AI_PROVIDER: 'openai' }).join(' ')).toContain('AI_PROVIDER must be one of: mock, gemini, kie, anthropic');
  });

  it('never puts a key value into a problem message', () => {
    const list = problems({ AI_PROVIDER: 'kie', KIE_API_KEY: KIE_KEY, KIE_BASE_URL: 'ftp://x', KIE_MODEL: 'bad' }).join('\n');
    expect(list).not.toContain(KIE_KEY);
  });

  it('builds no client for a provider without its key', () => {
    expect(createAnthropicClient(ai({ AI_PROVIDER: 'gemini' }))).toBeNull();
    expect(createAnthropicClient(ai({ AI_PROVIDER: 'kie' }))).toBeNull();
  });
});

describe('Gemini schema conversion', () => {
  it('turns the tools’ nullable fields into the type-list form Gemini documents', () => {
    const schema = toGeminiSchema(RECEPTIONIST_TOOLS[0] && (RECEPTIONIST_TOOLS[0] as { input_schema: unknown }).input_schema) as Record<string, any>;
    expect(schema.properties.email).toEqual({ type: ['string', 'null'], description: 'Email address, if the customer gave one; otherwise null.' });
    expect(schema.properties.request_type.enum).toContain('appointment');
    expect(schema.additionalProperties).toBe(false);
    expect(JSON.stringify(schema)).not.toContain('anyOf');
  });
});

// ---------- Through the app: Gemini ----------

let app: TestApp;
let publicKey: string;
let gemini: FakeGemini;
let geminiHandler: ApiHandler;

const aiConfig = (env: Record<string, string>): AiConfig => {
  const problems: string[] = [];
  const config = loadAiConfig((name) => env[name], problems);
  if (problems.length) throw new Error(problems.join(' '));
  return config;
};
const handlerFor = (ai: AiConfig, transport: typeof fetch) => createApp({ ...app.deps, config: { ...app.config, ai }, anthropic: createAnthropicClient(ai, { fetch: transport }) });

beforeAll(async () => {
  app = await createTestApp();
  const owner = app.browser();
  ({ publicKey } = await owner.signUpWithBusiness('providers-owner@example.com', 'Harbour Dental (providers test)'));
  await owner.post('/api/knowledge', { kind: 'hours', title: 'Clinic timings', content: 'Monday to Saturday, 10 am to 8 pm. Closed on Sundays.', approve: true });
  await owner.post('/api/knowledge', { kind: 'services', title: 'Unreleased offer', content: 'SECRET DRAFT: 50% off whitening.', approve: false });
  await owner.patch('/api/business', { chatEnabled: true });
  gemini = new FakeGemini();
  geminiHandler = handlerFor(aiConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: GEMINI_KEY }), gemini.fetch);
});
afterAll(async () => {
  await app?.stop();
});
afterEach(() => {
  expect(gemini.pending).toBe(0);
  vi.restoreAllMocks();
});

const send = (browser: Browser, body: Record<string, unknown>) => browser.post('/api/public/chat', { businessKey: publicKey, ...body });
const customerOn = (handler: ApiHandler) => app.browser().use(handler);

const enquiry = {
  customer_name: 'Priya Raman',
  phone: '98765 43210',
  email: null,
  service: 'Teeth cleaning',
  preferred_time: 'Saturday morning',
  request_type: 'appointment',
  urgency: 'normal',
  notes: null,
};

describe('Gemini provider', () => {
  it('sends one grounded generateContent request with the key in a header, and returns the reply', async () => {
    gemini.reply(geminiText('We are open Monday to Saturday, 10 am to 8 pm.', 'sig_text_1'));
    const res = await send(customerOn(geminiHandler), { message: 'Are you open on Saturday?' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reply: { text: 'We are open Monday to Saturday, 10 am to 8 pm.', kind: 'assistant' }, leadSaved: false, handoffRequested: false });

    const { url, headers, body, raw } = gemini.last;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
    expect(headers.get('x-goog-api-key')).toBe(GEMINI_KEY);
    expect(url).not.toContain(GEMINI_KEY);
    expect(raw).not.toContain(GEMINI_KEY);
    // Grounding: the business's approved information goes in the system instruction, never drafts.
    const system: string = body.systemInstruction.parts[0].text;
    expect(system).toContain('Monday to Saturday, 10 am to 8 pm');
    expect(system).toContain('Harbour Dental (providers test)');
    expect(system).not.toContain('SECRET DRAFT');
    // The same two tools, declared with JSON Schema; the model decides when to call them.
    expect(body.tools[0].functionDeclarations.map((f: { name: string }) => f.name)).toEqual(['save_enquiry', 'request_human']);
    expect(body.tools[0].functionDeclarations[0].parametersJsonSchema.properties.phone).toEqual({ type: 'string', description: expect.any(String) });
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
    expect(body.generationConfig).toEqual({ maxOutputTokens: 8000, thinkingConfig: { thinkingLevel: 'LOW' } });
    // Claude-only options are not forwarded.
    for (const key of ['thinking', 'betas', 'fallbacks', 'cache_control', 'metadata', 'output_config', 'model']) expect(body).not.toHaveProperty(key);
    // The customer turn: the server's time note, then the customer's words.
    expect(body.contents).toHaveLength(1);
    expect(body.contents[0].role).toBe('user');
    expect(body.contents[0].parts[0].text).toMatch(/^\[Kartha server note: it is .+\]$/);
    expect(body.contents[0].parts[1]).toEqual({ text: 'Are you open on Saturday?' });
  });

  it('saves a lead through the tool loop and replays Gemini’s parts, signatures included, exactly as received', async () => {
    const customer = customerOn(geminiHandler);
    const callTurn = geminiCalls([{ id: 'fc_1', name: 'save_enquiry', args: enquiry }], 'sig_call_1');
    const replyTurn = geminiText('Thank you, Priya. The team will call you to confirm Saturday morning.', 'sig_text_2');
    gemini.reply(callTurn).reply(replyTurn);
    const first = await send(customer, { message: "I'm Priya Raman, 98765 43210. Teeth cleaning on Saturday morning, please." });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ reply: { text: 'Thank you, Priya. The team will call you to confirm Saturday morning.', kind: 'assistant' }, leadSaved: true });

    // The second call answers the function call by id and name, after the model turn exactly as received.
    const second = gemini.last.body;
    expect(second.contents).toHaveLength(3);
    expect(second.contents[1]).toEqual({ role: 'model', parts: callTurn.candidates[0].content.parts });
    const response = second.contents[2];
    expect(response.role).toBe('user');
    expect(response.parts[0].functionResponse).toMatchObject({ id: 'fc_1', name: 'save_enquiry', response: { output: { status: 'saved', phone_saved_as: '+919876543210' } } });

    // The lead is stored as usual.
    const lead = await app.t.db.query(`SELECT customer_name, phone, service, request_type FROM leads WHERE conversation_id = $1`, [first.body.conversationId]);
    expect(lead.rows[0]).toEqual({ customer_name: 'Priya Raman', phone: '+919876543210', service: 'Teeth cleaning', request_type: 'appointment' });

    // Next message: the whole history is replayed from the stored turns, signatures intact.
    gemini.reply(geminiText('Yes, we are open on Saturday.'));
    await send(customer, { conversationId: first.body.conversationId, visitorToken: first.body.visitorToken, message: 'And you are open that day?' });
    const third = gemini.last.body;
    expect(third.contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user', 'model', 'user']);
    expect(third.contents[1].parts).toEqual(callTurn.candidates[0].content.parts);
    expect(third.contents[3].parts).toEqual(replyTurn.candidates[0].content.parts);
    expect(JSON.stringify(third)).not.toContain('_kartha_');

    // Stored with the model that answered (the conversation's ai_mode column only knows claude/mock).
    const stored = await app.t.db.query(`SELECT DISTINCT model FROM messages WHERE conversation_id = $1 AND role = 'assistant'`, [first.body.conversationId]);
    expect(stored.rows).toEqual([{ model: 'gemini-3.8-flash' }]);
  });

  it('replays a turn whose function call comes before its text exactly as received', async () => {
    const callFirst = geminiResponse([
      { functionCall: { id: 'fc_order', name: 'save_enquiry', args: enquiry }, thoughtSignature: 'sig_order' },
      { text: 'Let me note your details.' },
    ]);
    gemini.reply(callFirst).reply(geminiText('Done. The team will call you.'));
    const res = await send(customerOn(geminiHandler), { message: "I'm Priya Raman, 98765 43210, for a cleaning on Saturday." });
    expect(res.body).toMatchObject({ leadSaved: true, reply: { text: 'Done. The team will call you.', kind: 'assistant' } });
    const contents = gemini.last.body.contents;
    expect(contents[1]).toEqual({ role: 'model', parts: callFirst.candidates[0].content.parts });
    expect(contents[2].parts[0].functionResponse).toMatchObject({ id: 'fc_order', name: 'save_enquiry', response: { output: { status: 'saved' } } });
  });

  it('flags a handover through request_human', async () => {
    gemini
      .reply(geminiCalls([{ id: 'fc_h', name: 'request_human', args: { reason: 'urgent', urgency: 'urgent', summary: 'Severe toothache since last night.' } }], 'sig_h'))
      .reply(geminiText('I have asked the team to call you as soon as possible.'));
    const res = await send(customerOn(geminiHandler), { message: 'I have a terrible toothache, I need someone now.' });
    expect(res.body).toMatchObject({ handoffRequested: true, reply: { kind: 'assistant' } });
  });

  it('rewrites a self-correcting reply with a JSON-schema request, then replays the corrected text', async () => {
    const customer = customerOn(geminiHandler);
    gemini
      .reply(geminiText('We open again tomorrow... actually, Sunday is our closed day, so we reopen on Monday at 10 am.', 'sig_slip'))
      .reply(geminiText(JSON.stringify({ reply: 'We are closed on Sunday and reopen on Monday at 10 am.' })));
    const res = await send(customer, { message: 'When do you open next?' });
    expect(res.body.reply.text).toBe('We are closed on Sunday and reopen on Monday at 10 am.');
    const revision = gemini.last.body;
    expect(revision.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseJsonSchema: { type: 'object', required: ['reply'] } });

    gemini.reply(geminiText('You are welcome.'));
    await send(customer, { conversationId: res.body.conversationId, visitorToken: res.body.visitorToken, message: 'Thanks' });
    // What the customer saw is what the model sees next, as plain text without the old signature.
    expect(gemini.last.body.contents[1]).toEqual({ role: 'model', parts: [{ text: 'We are closed on Sunday and reopen on Monday at 10 am.' }] });
  });

  describe('other failures send the fixed notice after exactly one request (nothing is retried)', () => {
    const cases: [string, () => Response | Record<string, unknown>, string][] = [
      ['an invalid API key', () => geminiHttpError(400, 'API key not valid. Please pass a valid API key.', 'API_KEY_INVALID'), notices.unavailable],
      ['a wrong key or project (403)', () => geminiHttpError(403, 'Permission denied.'), notices.unavailable],
      ['a server error (500)', () => geminiHttpError(500, 'Internal error.'), notices.unavailable],
      ['a gateway timeout (504), even with a Retry-After', () => geminiHttpError(504, 'Deadline exceeded.', undefined, { 'retry-after': '0' }), notices.unavailable],
      ['a body that is not JSON', () => new Response('<html>Bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } }), notices.unavailable],
      ['no candidates', () => ({ usageMetadata: {} }), notices.unavailable],
      ['a malformed function call', () => geminiResponse([], 'MALFORMED_FUNCTION_CALL'), notices.unavailable],
      ['a missing thought signature', () => geminiResponse([], 'MISSING_THOUGHT_SIGNATURE'), notices.unavailable],
      ['a safety stop', () => geminiResponse([], 'SAFETY'), notices.declined],
      ['a blocked prompt', () => ({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }), notices.declined],
    ];
    for (const [name, response, notice] of cases) {
      it(name, async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const before = gemini.requests.length;
        gemini.reply(response);
        const res = await send(customerOn(geminiHandler), { message: 'Hello?' });
        expect(res.status).toBe(200);
        expect(res.body.reply).toEqual({ text: notice, kind: 'notice' });
        expect(gemini.requests.length - before).toBe(1);
        const logged = JSON.stringify([...errors.mock.calls, ...warnings.mock.calls]);
        expect(logged).not.toContain(GEMINI_KEY);
        if (name === 'an invalid API key') expect(logged).toContain('HTTP 401');
      });
    }

    it('a network failure', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const failing = handlerFor(aiConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: GEMINI_KEY }), async () => {
        throw new TypeError('fetch failed');
      });
      const res = await send(customerOn(failing), { message: 'Hello?' });
      expect(res.body.reply).toEqual({ text: notices.unavailable, kind: 'notice' });
    });
  });

  it('stops waiting at the timeout and does not retry', async () => {
    let calls = 0;
    const hanging: typeof fetch = (_input, init) => {
      calls++;
      return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    };
    const client = new Anthropic({ apiKey: 'unused', baseURL: 'https://gemini.adapter.invalid', fetch: createGeminiFetch({ apiKey: GEMINI_KEY, fetch: hanging }), maxRetries: 0 });
    await expect(client.beta.messages.create({ model: 'gemini-3.8-flash', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { timeout: 50 })).rejects.toBeInstanceOf(
      Anthropic.APIConnectionTimeoutError,
    );
    expect(calls).toBe(1);
  });

  describe('overload retry: one retry, for HTTP 503 and 429 only', () => {
    // Retry-After: 0 keeps these tests instant; the waits themselves are checked in the next block.
    const busy = (status: 429 | 503) => geminiHttpError(status, status === 503 ? 'This model is currently experiencing high demand.' : 'Resource has been exhausted.', undefined, { 'retry-after': '0' });

    for (const status of [503, 429] as const) {
      it(`retries a ${status} once with the identical request, then answers normally`, async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const before = gemini.requests.length;
        gemini.reply(busy(status)).reply(geminiText('We are open Monday to Saturday, 10 am to 8 pm.'));
        const res = await send(customerOn(geminiHandler), { message: 'Are you open on Saturday?' });
        expect(res.body.reply).toEqual({ text: 'We are open Monday to Saturday, 10 am to 8 pm.', kind: 'assistant' });
        const sent = gemini.requests.slice(before);
        expect(sent).toHaveLength(2);
        expect(sent[1].raw).toBe(sent[0].raw);
      });
    }

    it('gives up after the one retry and sends the notice', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const before = gemini.requests.length;
      gemini.reply(busy(503)).reply(busy(503));
      const res = await send(customerOn(geminiHandler), { message: 'Hello?' });
      expect(res.body.reply).toEqual({ text: notices.unavailable, kind: 'notice' });
      expect(gemini.requests.length - before).toBe(2);
    });

    it('runs a tool call that arrives on the retry exactly once, and saves one lead', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const before = gemini.requests.length;
      gemini
        .reply(busy(503))
        .reply(geminiCalls([{ id: 'fc_retry', name: 'save_enquiry', args: enquiry }], 'sig_retry'))
        .reply(geminiText('Thank you, Priya. The team will call you to confirm.'));
      const res = await send(customerOn(geminiHandler), { message: "I'm Priya Raman, 98765 43210. Teeth cleaning on Saturday morning, please." });
      expect(res.body).toMatchObject({ leadSaved: true, reply: { text: 'Thank you, Priya. The team will call you to confirm.', kind: 'assistant' } });
      expect(gemini.requests.length - before).toBe(3);
      const leads = await app.t.db.query(`SELECT customer_name FROM leads WHERE conversation_id = $1`, [res.body.conversationId]);
      expect(leads.rows).toEqual([{ customer_name: 'Priya Raman' }]);
      const kinds = await app.t.db.query<{ kind: string }>(`SELECT kind FROM messages WHERE conversation_id = $1 ORDER BY seq`, [res.body.conversationId]);
      expect(kinds.rows.map((r) => r.kind)).toEqual(['customer', 'assistant', 'tool_results', 'assistant']);
    });

    it('applies to the reply check too: a rewrite after a retry is used, and one that still fails gives the notice', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const slip = 'We open again tomorrow... actually, Sunday is our closed day, so we reopen on Monday at 10 am.';
      gemini.reply(geminiText(slip)).reply(busy(503)).reply(geminiText(JSON.stringify({ reply: 'We are closed on Sunday and reopen on Monday at 10 am.' })));
      const revised = await send(customerOn(geminiHandler), { message: 'When do you open next?' });
      expect(revised.body.reply).toEqual({ text: 'We are closed on Sunday and reopen on Monday at 10 am.', kind: 'assistant' });

      gemini.reply(geminiText(slip)).reply(busy(503)).reply(busy(503));
      const failed = await send(customerOn(geminiHandler), { message: 'When do you open next?' });
      expect(failed.body.reply).toEqual({ text: notices.unavailable, kind: 'notice' });
      const stored = await app.t.db.query(`SELECT content, display_text FROM messages WHERE conversation_id = $1`, [failed.body.conversationId]);
      expect(JSON.stringify(stored.rows)).not.toContain('actually');
    });
  });

  describe('overload retry timing and limits (deterministic clock and wait)', () => {
    const T0 = 1_000_000;
    const ok = () => new Response(JSON.stringify(geminiText('Hello!')), { status: 200, headers: { 'content-type': 'application/json' } });
    const busy = (status: number, retryAfter?: string) => geminiHttpError(status, 'Busy.', undefined, retryAfter === undefined ? {} : { 'retry-after': retryAfter });
    /** A client whose Gemini transport answers from `responses`, with a fixed clock and a recorded (instant) wait. */
    const setup = (responses: Response[], random = 0.5) => {
      const calls: string[] = [];
      const waits: number[] = [];
      const transport: typeof fetch = async (_input, init) => {
        calls.push(String(init?.body));
        const next = responses.shift();
        if (!next) throw new Error('No scripted response left');
        return next;
      };
      const timing = { now: () => T0, sleep: async (ms: number) => void waits.push(ms), random: () => random };
      const client = new Anthropic({ apiKey: 'unused', baseURL: 'https://gemini.adapter.invalid', maxRetries: 0, fetch: createGeminiFetch({ apiKey: GEMINI_KEY, fetch: transport, timing }) });
      const ask = (timeout = 30_000) => client.beta.messages.create({ model: 'gemini-3.8-flash', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { timeout });
      return { calls, waits, ask };
    };

    it('waits about a second (with jitter) without Retry-After, and honours a valid Retry-After in seconds or as a date', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const plain = setup([busy(503), ok()]);
      await plain.ask();
      expect(plain.waits).toEqual([1_250]);
      expect(plain.calls).toHaveLength(2);
      const seconds = setup([busy(429, '3'), ok()]);
      await seconds.ask();
      expect(seconds.waits).toEqual([3_000]);
      const date = setup([busy(503, new Date(T0 + 2_000).toUTCString()), ok()]);
      await date.ask();
      expect(date.waits).toEqual([2_000]);
      const invalid = setup([busy(503, 'soon'), ok()], 0);
      await invalid.ask();
      expect(invalid.waits).toEqual([1_000]);
    });

    it('does not retry when the requested wait or the deadline does not allow it, and returns the error', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const tooLong = setup([busy(503, '6')]);
      await expect(tooLong.ask()).rejects.toMatchObject({ status: 503 });
      expect(tooLong.calls).toHaveLength(1);
      expect(tooLong.waits).toEqual([]);
      // A 9 s deadline minus the 1.25 s wait leaves 7.75 s, under the 8 s a retry needs; 10 s leaves 8.75 s.
      const tight = setup([busy(503)]);
      await expect(tight.ask(9_000)).rejects.toMatchObject({ status: 503 });
      expect(tight.calls).toHaveLength(1);
      const enough = setup([busy(503), ok()]);
      await enough.ask(10_000);
      expect(enough.calls).toHaveLength(2);
    });

    it('does not retry when the deadline is unknown', async () => {
      let calls = 0;
      const adapter = createGeminiFetch({ apiKey: GEMINI_KEY, fetch: async () => (calls++, busy(503, '0')), timing: { now: () => T0, sleep: async () => {} } });
      const res = await adapter('https://gemini.adapter.invalid/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
      expect(res.status).toBe(503);
      expect(calls).toBe(1);
    });

    it('sends no retry when the request is cancelled during the wait', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const controller = new AbortController();
      let calls = 0;
      const transport: typeof fetch = async () => {
        calls++;
        setTimeout(() => controller.abort(), 20);
        return busy(503, '1');
      };
      const client = new Anthropic({ apiKey: 'unused', baseURL: 'https://gemini.adapter.invalid', maxRetries: 0, fetch: createGeminiFetch({ apiKey: GEMINI_KEY, fetch: transport }) });
      await expect(client.beta.messages.create({ model: 'gemini-3.8-flash', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { signal: controller.signal })).rejects.toBeInstanceOf(
        Anthropic.APIUserAbortError,
      );
      expect(calls).toBe(1);
    });

    it('never retries a connection failure or any other HTTP error', async () => {
      let calls = 0;
      const failing = new Anthropic({
        apiKey: 'unused',
        baseURL: 'https://gemini.adapter.invalid',
        maxRetries: 0,
        fetch: createGeminiFetch({
          apiKey: GEMINI_KEY,
          fetch: async () => {
            calls++;
            throw new TypeError('fetch failed');
          },
        }),
      });
      await expect(failing.beta.messages.create({ model: 'gemini-3.8-flash', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(Anthropic.APIConnectionError);
      expect(calls).toBe(1);
      for (const status of [400, 403, 500, 502, 504]) {
        const once = setup([busy(status, '0')]);
        await expect(once.ask()).rejects.toMatchObject({ status });
        expect(once.calls).toHaveLength(1);
      }
    });
  });

  it('a declined reply is not stored in the transcript', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    gemini.reply(geminiResponse([], 'SAFETY'));
    const res = await send(customerOn(geminiHandler), { message: 'Something unsafe' });
    const rows = await app.t.db.query<{ kind: string }>(`SELECT kind FROM messages WHERE conversation_id = $1 ORDER BY seq`, [res.body.conversationId]);
    expect(rows.rows.map((r) => r.kind)).toEqual(['customer', 'notice']);
  });
});

describe('missing credentials', () => {
  it('chat says the assistant is unavailable and health names the missing setting, without secrets', async () => {
    const ai = aiConfig({ AI_PROVIDER: 'gemini' });
    const handler = createApp({ ...app.deps, config: { ...app.config, ai }, anthropic: createAnthropicClient(ai) });
    const res = await send(customerOn(handler), { message: 'Hi' });
    expect(res.status).toBe(503);
    expect(res.body.error).toEqual({ code: 'ai_not_configured', message: 'The assistant is not available right now. Please try again later.' });
    const health = await customerOn(handler).get('/api/health');
    expect(health.body.ai).toEqual({ mode: 'not_configured', provider: 'gemini', model: null, missing: 'GEMINI_API_KEY' });
  });
});

describe('mock provider', () => {
  it('answers offline with no credentials at all', async () => {
    const ai = aiConfig({ AI_PROVIDER: 'mock' });
    const handler = createApp({ ...app.deps, config: { ...app.config, ai }, anthropic: createAnthropicClient(ai) });
    const res = await send(customerOn(handler), { message: 'What are your timings?' });
    expect(res.status).toBe(200);
    expect(res.body.reply.text).toContain('Mock reply');
    expect((await customerOn(handler).get('/api/health')).body.ai).toEqual({ mode: 'mock', provider: 'mock', model: null });
  });
});

// ---------- Anthropic (Claude) ----------

describe('Anthropic provider', () => {
  it('always sends Claude requests to the official API, ignoring ANTHROPIC_BASE_URL in the environment', async () => {
    const previous = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = 'https://attacker.example';
    try {
      const claude = new FakeClaude().reply(textReply('Hello! We are open Monday to Saturday.'));
      const res = await send(customerOn(handlerFor(aiConfig({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-test' }), claude.fetch)), { message: 'Hi' });
      expect(res.body.reply).toEqual({ text: 'Hello! We are open Monday to Saturday.', kind: 'assistant' });
      expect(claude.requests.length).toBeGreaterThan(0);
      for (const { url } of claude.requests) expect(new URL(url).origin).toBe('https://api.anthropic.com');
      expect(claude.last.headers.get('x-api-key')).toBe('sk-ant-test');
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = previous;
    }
  });
});

// ---------- KIE.ai ----------

describe('KIE.ai provider', () => {
  const kieAi = () => aiConfig({ AI_PROVIDER: 'kie', KIE_API_KEY: KIE_KEY, KIE_MODEL: 'claude-haiku-5-5' });

  it('sends the Claude request to KIE with a Bearer key and never the Anthropic key', async () => {
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-must-not-leak';
    try {
      const kie = new FakeClaude().reply(textReply('Hello! We are open Monday to Saturday.'));
      const res = await send(customerOn(handlerFor(kieAi(), kie.fetch)), { message: 'Hi' });
      expect(res.body.reply).toEqual({ text: 'Hello! We are open Monday to Saturday.', kind: 'assistant' });
      const { url, headers, body } = kie.last;
      expect(url).toBe('https://api.kie.ai/anthropic/v1/messages?beta=true');
      expect(headers.get('authorization')).toBe(`Bearer ${KIE_KEY}`);
      expect(headers.get('x-api-key')).toBeNull();
      expect(JSON.stringify([...headers.entries()])).not.toContain('sk-ant-must-not-leak');
      expect(body.model).toBe('claude-haiku-5-5');
      expect(body.system[0].text).toContain('Monday to Saturday, 10 am to 8 pm');
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
    }
  });

  it('treats KIE’s HTTP 200 error body as an error and sends the notice once', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kie = new FakeClaude().reply({ code: 402, msg: 'Insufficient credits', data: null });
    const res = await send(customerOn(handlerFor(kieAi(), kie.fetch)), { message: 'Hi' });
    expect(res.body.reply).toEqual({ text: notices.unavailable, kind: 'notice' });
    expect(kie.requests).toHaveLength(1);
    expect(JSON.stringify(errors.mock.calls)).toContain('HTTP 402');
    expect(JSON.stringify(errors.mock.calls)).not.toContain(KIE_KEY);
  });
});

// ---------- Switching providers mid-conversation ----------

describe('switching providers mid-conversation', () => {
  it('continues a Claude conversation on Gemini without Claude-only blocks', async () => {
    const customer = app.browser();
    app.fake.reply(toolReply([{ id: 'toolu_c1', name: 'save_enquiry', input: enquiry }], 'claude_sig_1')).reply(textReply('Thanks, the team will call you.', 'claude_sig_2'));
    const first = await send(customer, { message: "I'm Priya Raman, 98765 43210, for a cleaning." });
    expect(first.body.leadSaved).toBe(true);

    gemini.reply(geminiText('We are open on Saturday from 10 am.'));
    const next = await send(customer.use(geminiHandler), { conversationId: first.body.conversationId, visitorToken: first.body.visitorToken, message: 'Open Saturday?' });
    expect(next.body.reply.kind).toBe('assistant');
    const contents = gemini.last.body.contents;
    expect(contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user', 'model', 'user']);
    expect(contents[1].parts[0].text).toContain('save_enquiry');
    expect(contents[2].parts[0].text).toContain('Result of the save_enquiry tool');
    expect(contents[3].parts).toEqual([{ text: 'Thanks, the team will call you.' }]);
    const raw = gemini.last.raw;
    expect(raw).not.toContain('claude_sig');
    expect(raw).not.toContain('"thinking"');
    // Claude's tool call has no Gemini signature, so it is not sent as a functionCall part.
    expect(raw).not.toContain('"functionCall":');
  });

  it('continues a Gemini conversation on a Claude endpoint without Kartha’s replay fields', async () => {
    gemini.reply(geminiCalls([{ id: 'fc_9', name: 'save_enquiry', args: enquiry }], 'sig_9')).reply(geminiText('Thank you!', 'sig_10'));
    const customer = customerOn(geminiHandler);
    const first = await send(customer, { message: "I'm Priya Raman, 98765 43210." });
    expect(first.body.leadSaved).toBe(true);
    const stored = await app.t.db.query(`SELECT content FROM messages WHERE conversation_id = $1 AND role = 'assistant' ORDER BY seq LIMIT 1`, [first.body.conversationId]);
    expect(stored.rows[0].content[0][GEMINI_PARTS]).toBeDefined();

    const kie = new FakeClaude().reply(textReply('Yes, Saturday works.'));
    const kieAi = aiConfig({ AI_PROVIDER: 'kie', KIE_API_KEY: KIE_KEY, KIE_MODEL: 'claude-haiku-5-5' });
    const next = await send(customer.use(handlerFor(kieAi, kie.fetch)), { conversationId: first.body.conversationId, visitorToken: first.body.visitorToken, message: 'Saturday ok?' });
    expect(next.body.reply.text).toBe('Yes, Saturday works.');
    const sent = JSON.stringify(kie.last.body);
    expect(sent).not.toContain('_kartha_');
    expect(sent).not.toContain('sig_9');
    // The tool call and its result still pair up by id.
    const toolUse = kie.last.body.messages[1].content.find((b: { type: string }) => b.type === 'tool_use');
    expect(kie.last.body.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: toolUse.id });
  });
});
