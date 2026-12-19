import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { notices } from '../src/server/ai/turn.ts';
import { Browser, createTestApp, type TestApp } from './helpers/app.ts';
import { apiError, message, refusal, text, textReply, thinking, toolReply, toolUse } from './helpers/fake-claude.ts';

let app: TestApp;
let owner: Browser;
let publicKey: string;
let businessId: string;

beforeAll(async () => {
  app = await createTestApp();
  owner = app.browser();
  ({ publicKey, businessId } = await owner.signUpWithBusiness('chat-owner@example.com'));
  await owner.post('/api/knowledge', { kind: 'hours', title: 'Clinic timings', content: 'Monday to Saturday, 10 am to 8 pm. Closed on Sundays.', approve: true });
  await owner.post('/api/knowledge', { kind: 'prices', title: 'Consultation fee', content: 'Consultation: ₹500.', approve: true });
  await owner.post('/api/knowledge', { kind: 'services', title: 'Unreleased offer', content: 'SECRET DRAFT: 50% off whitening.', approve: false });
  await owner.patch('/api/business', { chatEnabled: true, handoffMessage: 'For urgent help call the clinic on 080 1234 5678.' });
});
afterAll(async () => {
  await app?.stop();
});
beforeEach(() => {
  expect(app.fake.pending).toBe(0);
});

const send = (browser: Browser, body: Record<string, unknown>) => browser.post('/api/public/chat', { businessKey: publicKey, ...body });

describe('a customer conversation', () => {
  it('sends a correctly shaped, grounded request to Claude and returns the reply', async () => {
    app.fake.reply(textReply('We are open Monday to Saturday, 10 am to 8 pm.'));
    const customer = app.browser();
    const res = await send(customer, { message: 'Are you open on Saturday?' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reply: { text: 'We are open Monday to Saturday, 10 am to 8 pm.', kind: 'assistant' }, leadSaved: false });
    expect(res.body.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.visitorToken).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const { url, headers, body } = app.fake.last;
    expect(url).toContain('/v1/messages');
    expect(body.model).toBe('claude-opus-5-5');
    expect(body.max_tokens).toBe(8000);
    // Thinking is always on: adaptive, effort-controlled, with graceful handling of history changes.
    expect(body.thinking).toEqual({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
    expect(body.output_config).toEqual({ effort: 'low' });
    // Opus 5.5 rejects forced tool use; tools are strict and the choice is automatic.
    expect(body.tool_choice).toEqual({ type: 'auto' });
    expect(body.tools.map((t: { name: string; strict: boolean }) => [t.name, t.strict])).toEqual([
      ['save_enquiry', true],
      ['request_human', true],
    ]);
    expect(body.fallbacks).toBe('default');
    expect(headers.get('anthropic-beta')?.split(',')).toEqual(['thinking-binding-controls-2026-08-01', 'server-side-fallback-2026-07-01']);
    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    expect(body.metadata.user_id).toMatch(/^[0-9a-f]{32}$/);
    expect(headers.get('x-api-key')).toBe('test-key');

    // Grounding: approved information only, never drafts.
    const system: string = body.system[0].text;
    expect(system).toContain('Monday to Saturday, 10 am to 8 pm');
    expect(system).toContain('Consultation: ₹500.');
    expect(system).not.toContain('SECRET DRAFT');
    expect(system).toContain('For urgent help call the clinic on 080 1234 5678.');
    expect(system).toContain('Harbour Dental (test)');

    // The customer turn carries the server's time note, then the customer's words.
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe('user');
    expect(body.messages[0].content[0].text).toMatch(/^\[Kartha server note: it is .+ at the business \(Asia\/Kolkata\)\. Tomorrow is \w+, \d+ \w+ \d{4}\.\]$/);
    expect(body.messages[0].content[1]).toEqual({ type: 'text', text: 'Are you open on Saturday?' });
  });

  it('captures a lead through the tool loop and replays the history byte-for-byte on the next turn', async () => {
    const customer = app.browser();
    app.fake.reply(textReply('Happy to help. May I have your name and mobile number?', 'sig_turn1'));
    const first = await send(customer, { message: 'I want to book a cleaning' });
    const ref = { conversationId: first.body.conversationId, visitorToken: first.body.visitorToken };

    app.fake
      .reply(
        message(
          [thinking('sig_turn2'), text('Thanks Asha, saving that now.'), toolUse('toolu_1', 'save_enquiry', {
            customer_name: 'Asha Rao',
            phone: '98765 43210',
            email: null,
            service: 'Teeth cleaning',
            preferred_time: 'Saturday morning',
            request_type: 'appointment',
            urgency: 'normal',
            notes: 'Wants a cleaning appointment on Saturday morning.',
          })],
          'tool_use',
        ),
      )
      .reply(textReply('Done! The team will call you to confirm your Saturday slot.', 'sig_turn2b'));
    const second = await send(customer, { ...ref, message: "I'm Asha Rao, 98765 43210, Saturday morning please" });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ reply: { text: 'Done! The team will call you to confirm your Saturday slot.' }, leadSaved: true });
    expect(second.body.visitorToken).toBeUndefined();

    // The lead is stored for this business, with an E.164 phone number.
    const leads = await app.t.db.query(`SELECT * FROM leads WHERE conversation_id = $1`, [ref.conversationId]);
    expect(leads.rows[0]).toMatchObject({
      business_id: businessId,
      customer_name: 'Asha Rao',
      phone: '+919876543210',
      service: 'Teeth cleaning',
      request_type: 'appointment',
      status: 'new',
      is_test: false,
    });

    // The follow-up request echoed the assistant turn exactly (thinking signature included) plus the tool result.
    const toolRound = app.fake.requests.at(-1)!.body;
    const echoed = toolRound.messages.at(-2);
    expect(echoed.role).toBe('assistant');
    expect(echoed.content[0]).toEqual({ type: 'thinking', thinking: '', signature: 'sig_turn2' });
    expect(echoed.content[2]).toMatchObject({ type: 'tool_use', id: 'toolu_1' });
    const toolResult = toolRound.messages.at(-1).content[0];
    expect(toolResult).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });
    expect(JSON.parse(toolResult.content)).toMatchObject({ status: 'saved', phone_saved_as: '+919876543210' });

    // Third turn: everything sent before is replayed unchanged, then the new message is appended.
    app.fake.reply(textReply('You are welcome!'));
    await send(customer, { ...ref, message: 'Thank you' });
    const replay = app.fake.last.body.messages;
    const previous = [...toolRound.messages, { role: 'assistant', content: [thinking('sig_turn2b'), text('Done! The team will call you to confirm your Saturday slot.')] }];
    expect(JSON.stringify(replay.slice(0, previous.length))).toBe(JSON.stringify(previous));
    expect(replay).toHaveLength(previous.length + 1);
    // ...and the system prompt and tools were identical on every request (cache- and thinking-safe).
    const systems = new Set(app.fake.requests.slice(-4).map((r) => JSON.stringify([r.body.system, r.body.tools])));
    expect(systems.size).toBe(1);

    // The customer can restore their chat after a reload, without seeing internal notes.
    const history = await customer.post('/api/public/chat/history', { businessKey: publicKey, ...ref });
    expect(history.status).toBe(200);
    expect(history.body.messages.map((m: { from: string; text: string }) => `${m.from}: ${m.text}`)).toEqual([
      'customer: I want to book a cleaning',
      'assistant: Happy to help. May I have your name and mobile number?',
      "customer: I'm Asha Rao, 98765 43210, Saturday morning please",
      'assistant: Thanks Asha, saving that now.',
      'assistant: Done! The team will call you to confirm your Saturday slot.',
      'customer: Thank you',
      'assistant: You are welcome!',
    ]);
  });

  it('updates the same lead when details change, keeping earlier fields and the earlier number', async () => {
    const customer = app.browser();
    const lead = (phone: string, email: string | null, notes: string | null) => ({
      customer_name: 'Ravi',
      phone,
      email,
      service: null,
      preferred_time: null,
      request_type: 'callback',
      urgency: 'normal',
      notes,
    });
    app.fake.reply(toolReply([{ id: 'toolu_a', name: 'save_enquiry', input: lead('9123456780', 'ravi@example.com', 'Wants a callback.') }])).reply(textReply('Saved.'));
    const first = await send(customer, { message: 'Ravi, 9123456780, ravi@example.com' });
    const ref = { conversationId: first.body.conversationId, visitorToken: first.body.visitorToken };
    app.fake.reply(toolReply([{ id: 'toolu_b', name: 'save_enquiry', input: lead('+91 91234 56789', null, null) }])).reply(textReply('Updated.'));
    await send(customer, { ...ref, message: 'Sorry, my number is 91234 56789' });
    const rows = await app.t.db.query(`SELECT phone, email, notes FROM leads WHERE conversation_id = $1`, [ref.conversationId]);
    expect(rows.rows).toEqual([{ phone: '+919123456789', email: 'ravi@example.com', notes: 'Wants a callback. Earlier phone: +919123456780.' }]);
  });

  it('keeps the original enquiry when a later turn hands over (regression: handover overwrote it)', async () => {
    // The real Haiku conversation: an appointment request, then a toothache and a request for a call.
    const customer = app.browser();
    app.fake
      .reply(
        toolReply([
          {
            id: 'toolu_book',
            name: 'save_enquiry',
            input: { customer_name: 'Priya Raman', phone: '98765 43210', email: null, service: 'Teeth cleaning', preferred_time: 'Saturday morning', request_type: 'appointment', urgency: 'normal', notes: 'Wants a teeth cleaning on Saturday morning.' },
          },
        ]),
      )
      .reply(textReply('Thank you, Priya. The team will contact you to confirm.'));
    const first = await send(customer, { message: "I'd like a teeth cleaning this Saturday morning. I'm Priya Raman, 98765 43210." });
    const ref = { conversationId: first.body.conversationId, visitorToken: first.body.visitorToken };

    // The handover turn re-saves the enquiry as a generic callback, exactly as the model did.
    app.fake
      .reply(
        toolReply([
          { id: 'toolu_human', name: 'request_human', input: { reason: 'urgent', urgency: 'high', summary: 'Bad toothache since last night; asks for a call back.' } },
          {
            id: 'toolu_resave',
            name: 'save_enquiry',
            input: { customer_name: 'Priya', phone: '98765 43210', email: null, service: 'Teeth cleaning; urgent toothache', preferred_time: 'Callback as soon as possible', request_type: 'callback', urgency: 'high', notes: 'Has a bad toothache and wants a call back.' },
          },
        ]),
      )
      .reply(textReply("I'm sorry you're in pain. I've asked the team to call you."));
    const second = await send(customer, { ...ref, message: 'I have a bad toothache since last night. Can someone call me?' });
    expect(second.body).toMatchObject({ leadSaved: true, handoffRequested: true });

    const lead = (await app.t.db.query(`SELECT * FROM leads WHERE conversation_id = $1`, [ref.conversationId])).rows[0];
    expect(lead).toMatchObject({
      customer_name: 'Priya Raman', // the shortened "Priya" did not replace the full name
      phone: '+919876543210',
      service: 'Teeth cleaning; urgent toothache', // the original service is still there
      request_type: 'appointment', // not downgraded to a generic callback
      urgency: 'high', // urgency may go up
    });
    expect(lead.preferred_time).toContain('Saturday morning');
    expect(lead.notes).toContain('Wants a teeth cleaning on Saturday morning.');
    expect(lead.notes).toContain('Has a bad toothache and wants a call back.');

    // The handover itself is stored separately, on the conversation...
    const conversation = (await app.t.db.query(`SELECT handoff_reason, handoff_urgency, handoff_summary FROM conversations WHERE id = $1`, [ref.conversationId])).rows[0];
    expect(conversation).toEqual({ handoff_reason: 'urgent', handoff_urgency: 'high', handoff_summary: 'Bad toothache since last night; asks for a call back.' });
    // ...and shown next to the lead for the owner.
    const dto = (await owner.get('/api/leads')).body.leads.find((l: { conversationId: string }) => l.conversationId === ref.conversationId);
    expect(dto).toMatchObject({ requestType: 'appointment', needsHuman: true, handoff: { reason: 'urgent', urgency: 'high', summary: 'Bad toothache since last night; asks for a call back.' } });

    // The model is told what is now on file, so it can confirm accurately.
    const result = app.fake.last.body.messages.at(-1).content.find((b: { tool_use_id: string }) => b.tool_use_id === 'toolu_resave');
    expect(JSON.parse(result.content)).toMatchObject({ status: 'updated', on_file: { request_type: 'appointment', urgency: 'high' } });
  });

  it('returns invalid tool input to Claude as an error instead of saving it', async () => {
    const customer = app.browser();
    app.fake
      .reply(toolReply([{ id: 'toolu_bad', name: 'save_enquiry', input: { customer_name: 'Meena', phone: '12345', email: null, service: null, preferred_time: null, request_type: 'callback', urgency: 'normal', notes: null } }]))
      .reply(textReply('That number looks short. Could you check it?'));
    const res = await send(customer, { message: 'Meena, 12345' });
    expect(res.body).toMatchObject({ leadSaved: false, reply: { text: 'That number looks short. Could you check it?' } });
    const result = app.fake.last.body.messages.at(-1).content[0];
    expect(result.is_error).toBe(true);
    expect(JSON.parse(result.content).error).toContain('phone number');
    expect((await app.t.db.query(`SELECT 1 FROM leads WHERE conversation_id = $1`, [res.body.conversationId])).rowCount).toBe(0);
  });

  it('hands over to a human: flags the conversation for the team', async () => {
    const customer = app.browser();
    app.fake
      .reply(toolReply([{ id: 'toolu_h', name: 'request_human', input: { reason: 'complaint', urgency: 'high', summary: 'Unhappy with a filling done last week.' } }]))
      .reply(textReply('I am sorry. I have asked the team to contact you.'));
    const res = await send(customer, { message: 'I want to complain about my filling' });
    expect(res.body.handoffRequested).toBe(true);
    const row = await app.t.db.query(`SELECT needs_human, handoff_reason, handoff_urgency, handoff_summary FROM conversations WHERE id = $1`, [res.body.conversationId]);
    expect(row.rows[0]).toEqual({ needs_human: true, handoff_reason: 'complaint', handoff_urgency: 'high', handoff_summary: 'Unhappy with a filling done last week.' });

    const attention = await owner.get('/api/conversations?filter=attention');
    expect(attention.body.conversations.map((c: { id: string }) => c.id)).toContain(res.body.conversationId);
    expect((await owner.patch(`/api/conversations/${res.body.conversationId}`, { needsHuman: false })).status).toBe(200);
    const after = await owner.get('/api/conversations?filter=attention');
    expect(after.body.conversations.map((c: { id: string }) => c.id)).not.toContain(res.body.conversationId);
  });
});

describe('when Claude cannot answer', () => {
  it('sends a safe notice on a refusal and keeps the declined turn out of the history', async () => {
    const customer = app.browser();
    app.fake.reply(refusal());
    const res = await send(customer, { message: 'something the classifier declines' });
    expect(res.status).toBe(200);
    expect(res.body.reply).toEqual({ text: notices.declined, kind: 'notice' });

    app.fake.reply(textReply('Sure, how can I help?'));
    await send(customer, { conversationId: res.body.conversationId, visitorToken: res.body.visitorToken, message: 'ok, different question' });
    const history = app.fake.last.body.messages;
    expect(history).toHaveLength(3);
    expect(history[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: notices.declined }] });
  });

  it('sends a notice when the API fails, and the conversation still works afterwards', async () => {
    const customer = app.browser();
    app.fake.reply(apiError(500));
    const res = await send(customer, { message: 'hello?' });
    expect(res.status).toBe(200);
    expect(res.body.reply.kind).toBe('notice');
    expect(res.body.reply.text).toBe(notices.unavailable);
    app.fake.reply(textReply('Hello! How can I help?'));
    const next = await send(customer, { conversationId: res.body.conversationId, visitorToken: res.body.visitorToken, message: 'hello again' });
    expect(next.body.reply.text).toBe('Hello! How can I help?');
  });

  describe('a reply cut off before it ended (regression: half a sentence was shown as the answer)', () => {
    for (const stopReason of ['max_tokens', 'model_context_window_exceeded']) {
      it(`sends the notice instead of a reply that stopped at ${stopReason}, and never shows, stores or replays it`, async () => {
        const customer = app.browser();
        app.fake.reply(message([thinking('sig_cut'), text('We are open Monday to Saturday from 10 am to')], stopReason));
        const res = await send(customer, { message: 'What are your hours?' });
        expect(res.status).toBe(200);
        expect(res.body.reply).toEqual({ text: notices.unavailable, kind: 'notice' });

        // Only the notice is stored, carrying the cut-off reply's stop reason and token usage.
        const rows = (await app.t.db.query(`SELECT kind, display_text, stop_reason, usage FROM messages WHERE conversation_id = $1 ORDER BY seq`, [res.body.conversationId])).rows;
        expect(rows.map((r) => r.kind)).toEqual(['customer', 'notice']);
        expect(rows[1]).toMatchObject({ display_text: notices.unavailable, stop_reason: stopReason, usage: { output_tokens: 80 } });

        // The restored chat and the next request contain the notice, never the half sentence.
        const ref = { conversationId: res.body.conversationId, visitorToken: res.body.visitorToken };
        const history = await customer.post('/api/public/chat/history', { businessKey: publicKey, ...ref });
        expect(history.body.messages.map((m: { text: string }) => m.text)).toEqual(['What are your hours?', notices.unavailable]);
        app.fake.reply(textReply('We are open Monday to Saturday, 10 am to 8 pm.'));
        await send(customer, { ...ref, message: 'Your hours, please?' });
        expect(app.fake.last.body.messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: notices.unavailable }] });
        expect(JSON.stringify(app.fake.last.body.messages)).not.toContain('from 10 am to');
      });
    }

    it('runs no half-written tool call from a cut-off reply', async () => {
      app.fake.reply(message([thinking('sig_cut'), text('Let me save'), toolUse('toolu_cut', 'save_enquiry', { customer_name: 'X' })], 'max_tokens'));
      const res = await send(app.browser(), { message: 'long message' });
      expect(res.body).toMatchObject({ reply: { text: notices.unavailable, kind: 'notice' }, leadSaved: false });
      expect((await app.t.db.query(`SELECT 1 FROM leads WHERE conversation_id = $1`, [res.body.conversationId])).rowCount).toBe(0);
    });

    it('keeps the completed tool round before a cut-off final reply, so the lead is saved exactly once', async () => {
      const meera = { customer_name: 'Meera', phone: '9876501234', email: null, service: null, preferred_time: null, request_type: 'callback', urgency: 'normal', notes: null };
      app.fake.reply(toolReply([{ id: 'toolu_keep', name: 'save_enquiry', input: meera }])).reply(message([text('Thanks Meera, the team will call you on')], 'max_tokens'));
      const res = await send(app.browser(), { message: 'Meera, 9876501234, please call me back' });
      expect(res.body).toMatchObject({ reply: { text: notices.unavailable, kind: 'notice' }, leadSaved: true });
      const kinds = await app.t.db.query<{ kind: string }>(`SELECT kind FROM messages WHERE conversation_id = $1 ORDER BY seq`, [res.body.conversationId]);
      expect(kinds.rows.map((r) => r.kind)).toEqual(['customer', 'assistant', 'tool_results', 'notice']);
      const leads = await app.t.db.query(`SELECT customer_name FROM leads WHERE conversation_id = $1`, [res.body.conversationId]);
      expect(leads.rows).toEqual([{ customer_name: 'Meera' }]);
    });
  });

  it('keeps only text from before a server-side fallback switch point', async () => {
    const customer = app.browser();
    app.fake.reply(
      message(
        [thinking('sig_declined'), { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } }, text('Here is the answer from the fallback model.')],
        'end_turn',
        { model: 'claude-opus-4-8' },
      ),
    );
    const res = await send(customer, { message: 'question' });
    expect(res.body.reply.text).toBe('Here is the answer from the fallback model.');
    const stored = await app.t.db.query<{ content: { type: string }[]; model: string }>(`SELECT content, model FROM messages WHERE conversation_id = $1 AND kind = 'assistant'`, [res.body.conversationId]);
    expect(stored.rows[0].content.map((b) => b.type)).toEqual(['fallback', 'text']);
    expect(stored.rows[0].model).toBe('claude-opus-4-8');
  });

  it('runs only the tool calls it keeps after a fallback switch point, so every result has its call', async () => {
    const customer = app.browser();
    app.fake
      .reply(
        message(
          [
            toolUse('toolu_pre', 'request_human', { reason: 'other', urgency: 'normal', summary: 'before the switch' }),
            { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } },
            toolUse('toolu_post', 'save_enquiry', { customer_name: 'Lata', phone: '9876501234', email: null, service: null, preferred_time: null, request_type: 'callback', urgency: 'normal', notes: null }),
          ],
          'tool_use',
          { model: 'claude-opus-4-8' },
        ),
      )
      .reply(textReply('Saved after the fallback.'));
    const res = await send(customer, { message: 'Lata 9876501234' });
    expect(res.body).toMatchObject({ leadSaved: true, handoffRequested: false, reply: { text: 'Saved after the fallback.' } });
    const followUp = app.fake.last.body.messages;
    expect(followUp.at(-2).content.map((b: { id?: string; type: string }) => b.id ?? b.type)).toEqual(['fallback', 'toolu_post']);
    expect(followUp.at(-1).content.map((b: { tool_use_id: string }) => b.tool_use_id)).toEqual(['toolu_post']);
  });

  it('stops after three tool rounds', async () => {
    const customer = app.browser();
    for (let i = 0; i < 3; i++) {
      app.fake.reply(toolReply([{ id: `toolu_loop_${i}`, name: 'request_human', input: { reason: 'other', urgency: 'normal', summary: 'loop' } }]));
    }
    const res = await send(customer, { message: 'loop please' });
    expect(res.body.reply).toEqual({ text: notices.incomplete, kind: 'notice' });
    expect(app.fake.pending).toBe(0);
  });
});

describe('reply verification (regression: a reply corrected itself half-way)', () => {
  // The reply Claude Haiku 5.5 actually gave during the live test on 10 October 2026.
  const flawed =
    "Yes, we're open on Saturdays from 10 am to 8 pm. It's currently 10:47 pm on Saturday, so we're closed for today and will open again tomorrow... actually, Sunday is our closed day, so we'll reopen on Monday at 10 am.";
  const fixed = "Yes, we're open on Saturdays from 10 am to 8 pm. We're closed now and on Sundays, so we'll next open on Monday at 10 am.";
  const revision = (reply: string) => message([text(JSON.stringify({ reply }))], 'end_turn');

  it('rewrites a self-correcting reply into one answer before it is shown, stored or replayed', async () => {
    const customer = app.browser();
    app.fake.reply(textReply(flawed, 'sig_flawed')).reply(revision(fixed));
    const res = await send(customer, { message: 'Are you open on Saturdays, and until what time?' });
    expect(res.body.reply).toEqual({ text: fixed, kind: 'assistant' });

    // The check is a separate small request: same model, the draft only, no tools, a JSON answer.
    const check = app.fake.last.body;
    expect(check.model).toBe('claude-opus-5-5');
    expect(check.tools).toBeUndefined();
    expect(check.messages).toEqual([{ role: 'user', content: `<reply>\n${flawed}\n</reply>` }]);
    expect(check.system).toContain('If the reply does not correct itself, return it unchanged.');
    expect(check.output_config).toMatchObject({ effort: 'low', format: { type: 'json_schema' } });

    // Stored: the thinking block is untouched; only the text after it is replaced.
    const corrected = [{ type: 'thinking', thinking: '', signature: 'sig_flawed' }, { type: 'text', text: fixed }];
    const stored = (await app.t.db.query(`SELECT content, display_text, usage FROM messages WHERE conversation_id = $1 AND kind = 'assistant'`, [res.body.conversationId])).rows[0];
    expect(stored.content).toEqual(corrected);
    expect(stored.display_text).toBe(fixed);
    expect(stored.usage.revision).toBeDefined();

    // The restored chat and the next request only ever contain the corrected answer.
    const ref = { conversationId: res.body.conversationId, visitorToken: res.body.visitorToken };
    const history = await customer.post('/api/public/chat/history', { businessKey: publicKey, ...ref });
    expect(history.body.messages.at(-1).text).toBe(fixed);
    app.fake.reply(textReply('See you on Monday!'));
    await send(customer, { ...ref, message: 'Thanks' });
    expect(app.fake.last.body.messages[1]).toEqual({ role: 'assistant', content: corrected });
    expect(JSON.stringify(app.fake.last.body.messages)).not.toContain('actually');
  });

  it('does not spend a check on an ordinary reply', async () => {
    const ordinary = "Actually, yes: we're open until 8 pm today, so you won't have to wait.";
    const before = app.fake.requests.length;
    app.fake.reply(textReply(ordinary));
    const res = await send(app.browser(), { message: 'Open today?' });
    expect(res.body.reply.text).toBe(ordinary);
    expect(app.fake.requests.length - before).toBe(1);
  });

  it('never shows the self-correcting draft: if the check fails or corrects itself again, the notice goes instead', async () => {
    const storedDraft = async (conversationId: string) =>
      JSON.stringify((await app.t.db.query(`SELECT content, display_text FROM messages WHERE conversation_id = $1`, [conversationId])).rows).includes('actually');

    // The check request fails.
    const customer = app.browser();
    app.fake.reply(textReply(flawed)).reply(apiError(500));
    const failed = await send(customer, { message: 'Are you open on Saturdays?' });
    expect(failed.status).toBe(200);
    expect(failed.body.reply).toEqual({ text: notices.unavailable, kind: 'notice' });
    expect(await storedDraft(failed.body.conversationId)).toBe(false);
    const ref = { conversationId: failed.body.conversationId, visitorToken: failed.body.visitorToken };
    const history = await customer.post('/api/public/chat/history', { businessKey: publicKey, ...ref });
    expect(history.body.messages.map((m: { text: string }) => m.text)).toEqual(['Are you open on Saturdays?', notices.unavailable]);
    app.fake.reply(textReply('Yes, we are open on Saturdays from 10 am to 8 pm.'));
    await send(customer, { ...ref, message: 'So, Saturdays?' });
    expect(app.fake.last.body.messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: notices.unavailable }] });
    expect(JSON.stringify(app.fake.last.body.messages)).not.toContain('actually');

    // The rewrite corrects itself again.
    app.fake.reply(textReply(flawed)).reply(revision('We open tomorrow... wait, no, Monday.'));
    const rejected = await send(app.browser(), { message: 'Are you open on Saturdays?' });
    expect(rejected.body.reply).toEqual({ text: notices.unavailable, kind: 'notice' });
    expect(await storedDraft(rejected.body.conversationId)).toBe(false);
  });

  it('logs a check whose answer is not JSON without quoting that answer, which can name the customer', async () => {
    // Regression: JSON.parse's error quotes the start of the text it failed on, and that message was logged.
    const lines: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    try {
      app.fake.reply(textReply(flawed)).reply(message([text('Sure Priya, 98450 12345 is noted for Monday.')], 'end_turn'));
      const res = await send(app.browser(), { message: 'Are you open on Saturdays?' });
      expect(res.body.reply).toEqual({ text: notices.unavailable, kind: 'notice' });
    } finally {
      warn.mockRestore();
    }
    const log = lines.join('\n');
    expect(log).toContain('[ai] reply revision failed');
    expect(log).not.toMatch(/Priya|98450|12345/);
  });
});

describe('chat access rules', () => {
  it('rejects a wrong visitor token and unknown chat links', async () => {
    const customer = app.browser();
    app.fake.reply(textReply('Hi!'));
    const res = await send(customer, { message: 'hi' });
    const stranger = await send(app.browser(), { conversationId: res.body.conversationId, visitorToken: 'x'.repeat(32), message: 'let me in' });
    expect(stranger.status).toBe(404);
    expect((await app.browser().post('/api/public/chat', { businessKey: 'NoSuchBusinessKey123', message: 'hi' })).status).toBe(404);
    const history = await app.browser().post('/api/public/chat/history', { businessKey: publicKey, conversationId: res.body.conversationId, visitorToken: 'y'.repeat(32) });
    expect(history.status).toBe(404);
  });

  it('only lets the owner use the chat before it is switched on, and marks those chats as tests', async () => {
    const other = app.browser();
    const { publicKey: closedKey } = await other.signUpWithBusiness('closed-chat@example.com', 'Closed Salon');
    const customer = await app.browser().post('/api/public/chat', { businessKey: closedKey, message: 'hi' });
    expect(customer.status).toBe(403);
    expect(customer.body.error.code).toBe('chat_disabled');

    const info = await other.get(`/api/public/business?key=${closedKey}`);
    expect(info.body.business).toMatchObject({ name: 'Closed Salon', chatEnabled: false, ownerPreview: true });
    app.fake.reply(textReply('Hello from your assistant'));
    const preview = await other.post('/api/public/chat', { businessKey: closedKey, message: 'hi' });
    expect(preview.status).toBe(200);
    const row = await app.t.db.query(`SELECT is_test FROM conversations WHERE id = $1`, [preview.body.conversationId]);
    expect(row.rows[0].is_test).toBe(true);
  });

  it('refuses a second message while a reply is still being written', async () => {
    const customer = app.browser();
    app.fake.reply(textReply('First reply'));
    const res = await send(customer, { message: 'first' });
    await app.t.db.query(`UPDATE conversations SET turn_lock_until = now() + interval '1 minute' WHERE id = $1`, [res.body.conversationId]);
    const busy = await send(customer, { conversationId: res.body.conversationId, visitorToken: res.body.visitorToken, message: 'second' });
    expect(busy.status).toBe(409);
  });

  it('rate-limits a single visitor', async () => {
    const customer = app.browser('198.51.100.77');
    let conversation: Record<string, string> = {};
    for (let i = 0; i < 30; i++) {
      app.fake.reply(textReply(`reply ${i}`));
      const res = await send(customer, { ...conversation, message: `message ${i}` });
      expect(res.status).toBe(200);
      conversation = { conversationId: res.body.conversationId, visitorToken: res.body.visitorToken ?? conversation.visitorToken };
    }
    const limited = await send(customer, { ...conversation, message: 'one too many' });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('enforces the daily message ceiling per business', async () => {
    const handler = app.withConfig({ chatDailyLimitPerBusiness: 1 });
    const other = app.browser().use(handler);
    const { publicKey: key } = await other.signUpWithBusiness('daily-limit@example.com', 'Daily Limit Spa');
    await other.patch('/api/business', { chatEnabled: true });
    app.fake.reply(textReply('ok'));
    expect((await app.browser().use(handler).post('/api/public/chat', { businessKey: key, message: 'one' })).status).toBe(200);
    const second = await app.browser().use(handler).post('/api/public/chat', { businessKey: key, message: 'two' });
    expect(second.status).toBe(429);
  });

  it('explains when the AI is not configured', async () => {
    const res = await app.browser().use(app.withConfig({}, 'none')).post('/api/public/chat', { businessKey: publicKey, message: 'hi' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('ai_not_configured');
  });

  it('sends no fallback opt-in for Claude Haiku 5.5, which has no server-side fallback', async () => {
    const handler = app.withConfig({ ai: { model: 'claude-haiku-5-5' } });
    app.fake.reply(textReply('Hi from Haiku'));
    const res = await app.browser().use(handler).post('/api/public/chat', { businessKey: publicKey, message: 'hi' });
    expect(res.status).toBe(200);
    expect(app.fake.last.body.model).toBe('claude-haiku-5-5');
    expect(app.fake.last.body.fallbacks).toBeUndefined();
    expect(app.fake.last.headers.get('anthropic-beta')).toBe('thinking-binding-controls-2026-08-01');
  });
});

describe('the offline mock (KARTHA_AI_MODE=mock)', () => {
  it('runs the real pipeline: answers from approved info, saves leads and hands over', async () => {
    const handler = app.withConfig({ ai: { mode: 'mock', apiKey: null } }, 'mock');
    const customer = app.browser().use(handler);
    const answer = await customer.post('/api/public/chat', { businessKey: publicKey, message: 'What is the consultation fee?' });
    expect(answer.body.reply.text).toContain('₹500');
    expect(answer.body.reply.text).toContain('Mock reply');
    const ref = { conversationId: answer.body.conversationId, visitorToken: answer.body.visitorToken };

    const lead = await customer.post('/api/public/chat', { businessKey: publicKey, ...ref, message: 'My name is Kavya, call me on 99887 76655' });
    expect(lead.body.leadSaved).toBe(true);
    const human = await customer.post('/api/public/chat', { businessKey: publicKey, ...ref, message: 'Can I talk to a person?' });
    expect(human.body.handoffRequested).toBe(true);

    const row = await app.t.db.query(`SELECT l.customer_name, l.phone, c.ai_mode, c.needs_human FROM leads l JOIN conversations c ON c.id = l.conversation_id WHERE c.id = $1`, [ref.conversationId]);
    expect(row.rows[0]).toEqual({ customer_name: 'Kavya', phone: '+919988776655', ai_mode: 'mock', needs_human: true });
  });
});
