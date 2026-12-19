import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { limits } from '../src/shared/domain.ts';
import { Browser, createTestApp, type TestApp } from './helpers/app.ts';
import { message, text, textReply, thinking, toolUse } from './helpers/fake-claude.ts';

let app: TestApp;
let owner: Browser;
let publicKey: string;

beforeAll(async () => {
  app = await createTestApp();
  owner = app.browser();
  ({ publicKey } = await owner.signUpWithBusiness('owner-flows@example.com', 'Glow Salon'));
});
afterAll(async () => {
  await app?.stop();
});

describe('business settings', () => {
  it('updates settings and validates them', async () => {
    const res = await owner.patch('/api/business', { greeting: 'Namaste! How can we help?', city: '  ', chatEnabled: true });
    expect(res.status).toBe(200);
    expect(res.body.business).toMatchObject({ greeting: 'Namaste! How can we help?', city: null, chatEnabled: true, chatPath: `/chat?b=${publicKey}` });
    expect((await owner.patch('/api/business', { timezone: 'Mars/Olympus' })).status).toBe(400);
    expect((await owner.patch('/api/business', { category: 'restaurant' })).status).toBe(400);
  });

  it('refuses a contact number with no real country code as a field error, not a server error', async () => {
    // Regression: '+0…' passed the form check, and the database's CHECK on contact_phone then failed with a 500.
    expect((await owner.patch('/api/business', { contactPhone: '+91 98450 12345' })).body.business.contactPhone).toBe('+919845012345');
    const refused = await owner.patch('/api/business', { contactPhone: '+0123456789' });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('invalid_request');
    expect(refused.body.error.fields.contactPhone).toMatch(/Enter a phone number/);
    expect((await owner.get('/api/auth/me')).body.business.contactPhone).toBe('+919845012345');
  });
});

describe('approved knowledge', () => {
  it('only uses approved items, and an edit needs re-approval', async () => {
    const created = await owner.post('/api/knowledge', { kind: 'prices', title: 'Haircut', content: 'Haircut ₹400' });
    expect(created.status).toBe(201);
    expect(created.body.item.status).toBe('draft');
    const id = created.body.item.id;
    const promptOf = async () => (await owner.get('/api/assistant/prompt')).body.systemPrompt as string;
    expect(await promptOf()).not.toContain('Haircut ₹400');

    const approved = await owner.patch(`/api/knowledge/${id}`, { status: 'approved' });
    expect(approved.body.item.status).toBe('approved');
    expect(approved.body.item.approvedAt).not.toBeNull();
    expect(await promptOf()).toContain('Haircut ₹400');

    const edited = await owner.patch(`/api/knowledge/${id}`, { content: 'Haircut ₹450' });
    expect(edited.body.item.status).toBe('draft');
    expect(await promptOf()).not.toContain('Haircut ₹45');

    const editedAndApproved = await owner.patch(`/api/knowledge/${id}`, { content: 'Haircut ₹450', status: 'approved' });
    expect(editedAndApproved.body.item.status).toBe('approved');
    expect(await promptOf()).toContain('Haircut ₹450');

    expect((await owner.delete(`/api/knowledge/${id}`)).status).toBe(200);
    expect(await promptOf()).not.toContain('Haircut');
  });

  it('caps the total approved text the assistant receives', async () => {
    const big = 'x'.repeat(limits.knowledgeContentChars);
    const per = big.length + 'Big'.length;
    const fits = Math.floor(limits.knowledgeApprovedTotalChars / per);
    for (let i = 0; i < fits; i++) expect((await owner.post('/api/knowledge', { kind: 'other', title: 'Big', content: big, approve: true })).status).toBe(201);
    const over = await owner.post('/api/knowledge', { kind: 'other', title: 'Big', content: big, approve: true });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('knowledge_too_large');
    // It can still be saved as a draft.
    expect((await owner.post('/api/knowledge', { kind: 'other', title: 'Big', content: big })).status).toBe(201);
    const list = await owner.get('/api/knowledge');
    for (const item of list.body.items) await owner.delete(`/api/knowledge/${item.id}`);
  });
});

describe('leads and transcripts', () => {
  it('lists real leads, lets the owner update them, and shows the transcript with actions', async () => {
    app.fake
      .reply(
        message(
          [thinking('s1'), toolUse('toolu_l1', 'save_enquiry', { customer_name: 'Neha', phone: '+91 99000 11122', email: null, service: 'Bridal makeup', preferred_time: 'February', request_type: 'quote', urgency: 'high', notes: 'Wedding in February.' })],
          'tool_use',
        ),
      )
      .reply(textReply('Thanks Neha! Our bridal consultant will call you.'));
    const chat = await app.browser().post('/api/public/chat', { businessKey: publicKey, message: 'Bridal makeup quote please. Neha, +91 99000 11122' });
    expect(chat.status).toBe(200);

    // A test chat from the owner's preview is hidden unless asked for.
    app.fake.reply(message([thinking('s2'), toolUse('toolu_t', 'save_enquiry', { customer_name: 'Owner test', phone: '9999999999', email: null, service: null, preferred_time: null, request_type: 'other', urgency: 'low', notes: null })], 'tool_use')).reply(textReply('ok'));
    await owner.post('/api/public/chat', { businessKey: publicKey, message: 'test 9999999999' });

    const leads = (await owner.get('/api/leads')).body.leads;
    expect(leads.map((l: { customerName: string }) => l.customerName)).toEqual(['Neha']);
    expect((await owner.get('/api/leads?tests=include')).body.leads).toHaveLength(2);
    const lead = leads[0];
    expect(lead).toMatchObject({ phone: '+919900011122', service: 'Bridal makeup', requestType: 'quote', urgency: 'high', status: 'new', isTest: false });

    const updated = await owner.patch(`/api/leads/${lead.id}`, { status: 'contacted', ownerNotes: 'Called, sending packages on WhatsApp.' });
    expect(updated.body.lead).toMatchObject({ status: 'contacted', ownerNotes: 'Called, sending packages on WhatsApp.' });
    expect((await owner.get('/api/leads?status=contacted')).body.leads).toHaveLength(1);
    expect((await owner.get('/api/leads?status=new')).body.leads).toHaveLength(0);
    expect((await owner.patch(`/api/leads/${lead.id}`, { status: 'won' })).status).toBe(400);

    const transcript = await owner.get(`/api/conversations/${lead.conversationId}`);
    expect(transcript.status).toBe(200);
    expect(transcript.body.lead.customerName).toBe('Neha');
    expect(transcript.body.entries.map((e: { type: string; text: string }) => [e.type, e.text])).toEqual([
      ['customer', 'Bridal makeup quote please. Neha, +91 99000 11122'],
      ['action', 'save_enquiry'],
      ['assistant', 'Thanks Neha! Our bridal consultant will call you.'],
    ]);

    const conversations = (await owner.get('/api/conversations')).body.conversations;
    expect(conversations).toHaveLength(1);
    expect(conversations[0]).toMatchObject({ leadName: 'Neha', customerMessages: 1, lastCustomerText: 'Bridal makeup quote please. Neha, +91 99000 11122' });
  });

  it('does not lose a lead status set by the owner when the assistant updates the enquiry', async () => {
    app.fake
      .reply(message([thinking('s3'), text('Saving'), toolUse('toolu_s1', 'save_enquiry', { customer_name: 'Om', phone: '9811122233', email: null, service: null, preferred_time: null, request_type: 'callback', urgency: 'normal', notes: null })], 'tool_use'))
      .reply(textReply('Saved'));
    const customer = app.browser();
    const first = await customer.post('/api/public/chat', { businessKey: publicKey, message: 'Om 9811122233' });
    const lead = (await owner.get('/api/leads')).body.leads.find((l: { customerName: string }) => l.customerName === 'Om');
    await owner.patch(`/api/leads/${lead.id}`, { status: 'booked' });
    app.fake
      .reply(message([thinking('s4'), toolUse('toolu_s2', 'save_enquiry', { customer_name: 'Om Prakash', phone: '9811122233', email: null, service: 'Facial', preferred_time: null, request_type: 'appointment', urgency: 'normal', notes: null })], 'tool_use'))
      .reply(textReply('Updated'));
    await customer.post('/api/public/chat', { businessKey: publicKey, conversationId: first.body.conversationId, visitorToken: first.body.visitorToken, message: 'Full name Om Prakash, for a facial' });
    const after = (await owner.get('/api/leads')).body.leads.find((l: { id: string }) => l.id === lead.id);
    expect(after).toMatchObject({ customerName: 'Om Prakash', service: 'Facial', status: 'booked' });
  });
});
