import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRouter } from '../src/server/app.ts';
import { CLINIC_ROUTES } from '../src/server/clinic.ts';
import { Browser, createTestApp, type TestApp } from './helpers/app.ts';
import { textReply, toolReply } from './helpers/fake-claude.ts';

/**
 * Business-level data isolation: owner B must never see or change anything that belongs to
 * business A, whatever IDs B sends. Cross-tenant IDs behave exactly like IDs that don't exist (404).
 */
let app: TestApp;
let ownerA: Browser;
let ownerB: Browser;
let a: { businessId: string; publicKey: string };
let knowledgeOfA: string;
let conversationOfA: string;
let leadOfA: string;

beforeAll(async () => {
  app = await createTestApp();
  ownerA = app.browser();
  ownerB = app.browser();
  a = await ownerA.signUpWithBusiness('owner-a@example.com', 'Clinic A');
  await ownerB.signUpWithBusiness('owner-b@example.com', 'Salon B');

  knowledgeOfA = (await ownerA.post('/api/knowledge', { kind: 'prices', title: 'A prices', content: 'Cleaning ₹1,200', approve: true })).body.item.id;
  await ownerA.patch('/api/business', { chatEnabled: true });
  app.fake
    .reply(toolReply([{ id: 'toolu_iso', name: 'save_enquiry', input: { customer_name: 'Customer of A', phone: '9000000001', email: null, service: null, preferred_time: null, request_type: 'callback', urgency: 'normal', notes: null } }]))
    .reply(textReply('Saved'));
  const chat = await app.browser().post('/api/public/chat', { businessKey: a.publicKey, message: 'Call me, 9000000001' });
  conversationOfA = chat.body.conversationId;
  leadOfA = (await ownerA.get('/api/leads')).body.leads[0].id;
});
afterAll(async () => {
  await app?.stop();
});

describe('owner B cannot reach business A', () => {
  it('sees only their own lists', async () => {
    expect((await ownerB.get('/api/knowledge')).body.items).toEqual([]);
    expect((await ownerB.get('/api/leads')).body.leads).toEqual([]);
    expect((await ownerB.get('/api/conversations')).body.conversations).toEqual([]);
    expect((await ownerA.get('/api/leads')).body.leads).toHaveLength(1);
  });

  it("cannot read A's conversation or change A's records by ID", async () => {
    expect((await ownerB.get(`/api/conversations/${conversationOfA}`)).status).toBe(404);
    expect((await ownerB.patch(`/api/conversations/${conversationOfA}`, { needsHuman: false })).status).toBe(404);
    expect((await ownerB.patch(`/api/leads/${leadOfA}`, { status: 'spam' })).status).toBe(404);
    expect((await ownerB.patch(`/api/knowledge/${knowledgeOfA}`, { content: 'hacked' })).status).toBe(404);
    expect((await ownerB.delete(`/api/knowledge/${knowledgeOfA}`)).status).toBe(404);
  });

  it("left A's data untouched", async () => {
    const lead = (await ownerA.get('/api/leads')).body.leads[0];
    expect(lead.status).toBe('new');
    const item = (await ownerA.get('/api/knowledge')).body.items[0];
    expect(item).toMatchObject({ content: 'Cleaning ₹1,200', status: 'approved' });
    expect((await ownerA.get(`/api/conversations/${conversationOfA}`)).status).toBe(200);
  });

  it("does not see A's information in B's assistant instructions", async () => {
    const prompt = (await ownerB.get('/api/assistant/prompt')).body.systemPrompt as string;
    expect(prompt).toContain('Salon B');
    expect(prompt).not.toContain('Clinic A');
    expect(prompt).not.toContain('₹1,200');
  });

  it('cannot use a conversation of A through the chat link of B', async () => {
    const keyOfB = (await ownerB.get('/api/auth/me')).body.business.publicKey;
    await ownerB.patch('/api/business', { chatEnabled: true });
    const res = await app.browser().post('/api/public/chat/history', { businessKey: keyOfB, conversationId: conversationOfA, visitorToken: 'z'.repeat(32) });
    expect(res.status).toBe(404);
  });

  it('treats malformed IDs as not found', async () => {
    expect((await ownerA.get('/api/conversations/not-a-uuid')).status).toBe(404);
    expect((await ownerA.patch(`/api/leads/'; DROP TABLE leads; --`, { status: 'spam' })).status).toBe(404);
  });
});

const signature = (method: string, path: string) => `${method} ${path.replace(/:[a-zA-Z]+/g, ':id')}`;

/**
 * Every route the API registers has a recorded decision about who may reach what. A route added without one fails the
 * second test below, so it cannot ship unnoticed; then say here how it is protected, and test that (a clinic route in
 * CLINIC_ROUTES is covered by the test above, an /api/admin route by tests/admin.test.ts).
 */
describe('every API route has an isolation decision', () => {
  const reviewed: Record<string, string[]> = {
    'a visitor, no clinic data': [
      'GET /api/health', 'POST /api/auth/signup', 'POST /api/auth/login', 'POST /api/auth/logout', 'GET /api/auth/me', 'GET /api/auth/recovery',
      'POST /api/auth/password/forgot', 'POST /api/auth/password/reset', 'POST /api/auth/email/forgot', 'POST /api/auth/email/verify',
      'POST /api/auth/invite/check', 'POST /api/auth/invite/accept',
    ],
    "the signed-in user's own account or clinic, from their session": [
      'POST /api/account/password', 'POST /api/account/phone', 'POST /api/account/phone/verify', 'POST /api/account/phone/remove',
      'POST /api/account/sessions/revoke', 'POST /api/business', 'PATCH /api/business',
    ],
    "the web-chat dashboard: the owner's own clinic by session, ids tried in 'owner B cannot reach business A'": [
      'GET /api/knowledge', 'POST /api/knowledge', 'PATCH /api/knowledge/:id', 'DELETE /api/knowledge/:id', 'GET /api/assistant/prompt',
      'GET /api/leads', 'PATCH /api/leads/:id', 'GET /api/conversations', 'GET /api/conversations/:id', 'PATCH /api/conversations/:id',
    ],
    'a clinic chat key, a provider secret or a signed URL, never a clinic id from the client': [
      'GET /api/public/business', 'POST /api/public/chat', 'POST /api/public/chat/history', 'GET /api/exotel/:secret/:step',
      'POST /api/sms/status/:id/:signature', 'GET /api/voice/:file', 'HEAD /api/voice/:file',
    ],
  };

  it('lists no route that is gone, and every route that is left is a clinic route, an admin route or reviewed above', () => {
    const registered = createRouter().list().map(({ method, path }) => signature(method, path));
    const clinic = CLINIC_ROUTES.map(([method, path]) => signature(method, `/api${path}`));
    const listed = Object.values(reviewed).flat().map((route) => route.replace(/:[a-zA-Z]+/g, ':id'));
    expect(listed.filter((route) => !registered.includes(route)), 'listed here but no longer registered').toEqual([]);
    const decided = (route: string) => clinic.includes(route) || listed.includes(route) || route.split(' ')[1].startsWith('/api/admin');
    expect(registered.filter((route) => !decided(route)), 'registered with no isolation decision: add it above, with its test').toEqual([]);
    expect(clinic.every((route) => registered.includes(route))).toBe(true);
  });
});

describe("owner B cannot reach clinic A's doctors, calendars or bookings", () => {
  it("sees only B's own, and A's ids behave like unknown ones on every dashboard route", async () => {
    const doctorOfA = (await ownerA.post('/api/doctors', { name: 'Dr. Of A' })).body.doctor.id;
    await ownerA.call('PUT', `/api/doctors/${doctorOfA}/schedule`, { hours: [{ weekday: 1, start: '10:00', end: '12:00' }], slotMinutes: 15 });
    const monday = (() => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7));
      return d.toISOString().slice(0, 10);
    })();
    const bookingOfA = (await ownerA.post('/api/appointments', { doctorId: doctorOfA, date: monday, token: 1, status: 'booked', phone: '9000000002' })).body.appointment.id;
    const closureOfA = (await ownerA.post('/api/closures', { doctorId: doctorOfA, date: monday, start: '11:00', end: '12:00' })).body.closure.id;
    expect(bookingOfA && closureOfA).toBeTruthy();

    expect((await ownerB.get('/api/doctors')).body.doctors).toEqual([]);
    expect((await ownerB.get('/api/closures')).body.closures).toEqual([]);
    expect((await ownerB.get(`/api/appointments?from=${monday}&to=${monday}&show=all`)).body.appointments).toEqual([]);
    expect((await ownerB.get('/api/overview')).body).toMatchObject({ doctors: [], upcoming: [], prebooked: [] });

    const tries = [
      ['PATCH', `/api/doctors/${doctorOfA}`, { name: 'Taken over' }],
      ['PUT', `/api/doctors/${doctorOfA}/schedule`, { hours: [], slotMinutes: 15 }],
      ['GET', `/api/doctors/${doctorOfA}/calendar`, undefined],
      ['GET', `/api/doctors/${doctorOfA}/slots`, undefined],
      ['GET', `/api/appointments?from=${monday}&to=${monday}&doctorId=${doctorOfA}`, undefined],
      ['POST', '/api/appointments', { doctorId: doctorOfA, date: monday, token: 2, status: 'prebooked' }],
      ['POST', '/api/closures', { doctorId: doctorOfA, date: monday }],
      ['GET', `/api/appointments/${bookingOfA}`, undefined],
      ['PATCH', `/api/appointments/${bookingOfA}`, { notes: 'x' }],
      ['POST', `/api/appointments/${bookingOfA}/confirm`, {}],
      ['POST', `/api/appointments/${bookingOfA}/cancel`, {}],
      ['DELETE', `/api/closures/${closureOfA}`, undefined],
    ] as const;
    for (const [method, path, body] of tries) {
      const res = await ownerB.call(method, path, body);
      expect([res.status, res.body.error.code], `${method} ${path}`).toEqual([404, 'not_found']);
    }
    // Every clinic route is either tried above with another clinic's ids, or listed as taking none: a new one fails here
    // until its author does one or the other (whatever its parameter is called, and even if its ids come in the body).
    const ids = [doctorOfA, bookingOfA, closureOfA];
    const tried = new Set(tries.map(([method, path]) => signature(method, ids.reduce((p, id) => p.replace(id, ':id'), path.split('?')[0].replace(/^\/api/, '')))));
    const takesNoForeignId = ['GET /overview', 'GET /doctors', 'POST /doctors', 'GET /closures']; // checked above: B sees only its own, and creates in its own clinic
    const unguarded = CLINIC_ROUTES.map(([method, path]) => signature(method, path)).filter((route) => !tried.has(route) && !takesNoForeignId.includes(route));
    expect(unguarded).toEqual([]);
    expect((await ownerA.get(`/api/appointments/${bookingOfA}`)).body.appointment).toMatchObject({ status: 'booked', notes: null });
    expect((await ownerA.get('/api/closures')).body.closures).toHaveLength(1);
    expect((await ownerA.get('/api/doctors')).body.doctors[0]).toMatchObject({ name: 'Dr. Of A', hours: [{ weekday: 1, start: '10:00', end: '12:00' }] });
  });
});

describe("owner B's account actions stay in B's account", () => {
  it("never reach A's pending code, sessions or password", async () => {
    expect((await ownerA.post('/api/account/phone', { phone: '9811100001', currentPassword: 'long-enough-password' })).status).toBe(202);
    expect((await ownerB.post('/api/account/phone', { phone: '9811100002', currentPassword: 'long-enough-password' })).status).toBe(202);
    const codeOfA = app.sms.lastCode('+919811100001');
    if (codeOfA !== app.sms.lastCode('+919811100002')) expect((await ownerB.post('/api/account/phone/verify', { code: codeOfA })).status).toBe(400);

    const deviceOfB = app.browser();
    await deviceOfB.post('/api/auth/login', { email: 'owner-b@example.com', password: 'long-enough-password' });
    expect((await deviceOfB.post('/api/account/password', { currentPassword: 'long-enough-password', newPassword: 'b has a new password' })).status).toBe(200);
    expect((await deviceOfB.post('/api/account/sessions/revoke')).status).toBe(200);

    expect((await ownerA.get('/api/auth/me')).status).toBe(200);
    expect((await ownerA.post('/api/account/phone/verify', { code: codeOfA })).status).toBe(200);
    expect((await ownerA.get('/api/auth/me')).body.user.phone).toBe('+919811100001');
    expect((await app.browser().post('/api/auth/login', { email: 'owner-a@example.com', password: 'long-enough-password' })).status).toBe(200);
  });
});

describe('accounts without a business', () => {
  it('must finish onboarding before using business endpoints, and can onboard only once', async () => {
    const fresh = app.browser();
    await fresh.post('/api/auth/signup', { name: 'New Owner', email: 'new-owner@example.com', password: 'long-enough-password', signupCode: 'test-invite-code-123' });
    const res = await fresh.get('/api/knowledge');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('onboarding_required');
    expect((await fresh.post('/api/business', { name: 'Fresh Spa', category: 'salon' })).status).toBe(201);
    expect((await fresh.post('/api/business', { name: 'Second Spa', category: 'salon' })).status).toBe(409);
  });
});

describe("one clinic's SMS delivery report can't touch another clinic's SMS", () => {
  it('takes the SMS from its signed URL only, and refuses another SMS id, signature or SmsSid', async () => {
    const insert = async (businessId: string, ref: string) =>
      (
        await app.t.db.query<{ id: string }>(
          `INSERT INTO sms_messages (business_id, kind, to_phone, provider, provider_ref, status, sent_at, send_by)
           VALUES ($1, 'booking_confirmation', '+919845012345', 'exotel', $2, 'accepted', now(), now() + interval '25 minutes') RETURNING id`,
          [businessId, ref],
        )
      ).rows[0].id;
    const b = (await app.t.db.query<{ id: string }>(`SELECT id FROM businesses WHERE name = 'Salon B'`)).rows[0].id;
    const smsOfA = await insert(a.businessId, 'sid-iso-a');
    const smsOfB = await insert(b, 'sid-iso-b');
    const { smsCallbackSignature } = await import('../src/server/booking/sms-log.ts');
    const post = (id: string, signature: string, sid: string) =>
      app.handler(
        new Request(`http://kartha.test/api/sms/status/${id}/${signature}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ SmsSid: sid, Status: 'failed', DetailedStatusCode: '23082' }).toString(),
        }),
      );
    const signed = (id: string) => smsCallbackSignature(app.config.hashSecret, id);
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect((await post(smsOfA, signed(smsOfB), 'sid-iso-a')).status).toBe(404); // B's signature on A's id
      expect((await post(smsOfB, signed(smsOfB), 'sid-iso-a')).status).toBe(404); // B's URL naming A's SmsSid
    } finally {
      console.warn = warn;
    }
    const statuses = await app.t.db.query(`SELECT status FROM sms_messages WHERE id IN ($1, $2)`, [smsOfA, smsOfB]);
    expect(statuses.rows).toEqual([{ status: 'accepted' }, { status: 'accepted' }]);
  });
});
