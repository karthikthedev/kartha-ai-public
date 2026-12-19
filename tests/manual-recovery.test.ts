import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cancelRecovery,
  completeRecovery,
  findAccount,
  MIN_HOLD_HOURS,
  RecoveryError,
  startRecovery,
} from '../src/server/account/manual.ts';
import type { Accepted } from '../src/server/notify/index.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';

/**
 * Operator-assisted recovery (npm run account:recover) for an owner who has lost both their email and
 * their phone: the same account moves to a new email after a waiting period.
 */
let app: TestApp;
let clock = new Date('2026-10-13T10:00:00Z');
const hoursLater = (hours: number) => new Date(clock.getTime() + hours * 3_600_000);

beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
});
afterAll(async () => {
  await app?.stop();
});

const PASSWORD = 'long-enough-password';
const EVIDENCE = 'Saw the GST certificate; called the clinic on its Google-listed number.';
const accepted: Accepted = { ok: true, id: 'email_test' };
const refused: Accepted = { ok: false, reason: 'http_500_application_error' };

/** Records what each step would email, as the script does through Resend. */
function mailer(result: Accepted = accepted) {
  const sent: { to: string; token?: string; notBefore?: Date }[] = [];
  return {
    sent,
    notifyCurrentAddress: async (to: string, notBefore: Date) => (sent.push({ to, notBefore }), result),
    sendLink: async (to: string, token: string) => (sent.push({ to, token }), result),
  };
}

async function ownerAccount(email: string) {
  const browser = app.browser();
  const { businessId } = await browser.signUpWithBusiness(email);
  const account = await findAccount(app.t.db, { email });
  return { browser, businessId, account: account! };
}

const start = (userId: string, newEmail: string, mail = mailer(), extra: { holdHours?: number; evidence?: string } = {}) =>
  startRecovery(app.t.db, { userId, newEmail, evidence: extra.evidence ?? EVIDENCE, operator: 'Test operator', holdHours: extra.holdHours, now: clock, notifyCurrentAddress: mail.notifyCurrentAddress });

describe('operator-assisted recovery', () => {
  it('moves the same account to a new email after the waiting period, keeping its business', async () => {
    const { browser, businessId, account } = await ownerAccount('lost-both@example.com');
    await browser.post('/api/knowledge', { kind: 'services', title: 'Treatments', content: 'Cleaning, fillings', approve: true });
    await app.t.db.query(`UPDATE users SET phone = '+919811122233', phone_verified_at = $2 WHERE id = $1`, [account.userId, clock]);
    expect(account.business?.id).toBe(businessId);

    const mail = mailer();
    const recovery = await start(account.userId, 'New-Inbox@Example.com', mail);
    expect(recovery.new_email).toBe('new-inbox@example.com');
    expect(recovery.not_before).toEqual(hoursLater(72));
    // The current (old) address was warned as part of starting.
    expect(mail.sent).toEqual([{ to: 'lost-both@example.com', notBefore: hoursLater(72) }]);
    await expect(completeRecovery(app.t.db, { id: recovery.id, now: hoursLater(71), sendLink: mail.sendLink })).rejects.toThrow(/waiting period ends/);

    clock = hoursLater(73);
    const done = await completeRecovery(app.t.db, { id: recovery.id, now: clock, expectedUserId: account.userId, sendLink: mail.sendLink });
    expect(done.previous_email).toBe('lost-both@example.com');
    // The link went only to the new address; the token is not returned to the caller.
    const link = mail.sent.at(-1)!;
    expect(link.to).toBe('new-inbox@example.com');
    expect(done).not.toHaveProperty('token');

    // The same user row, now with the new email, no phone, no sessions and an unusable password.
    const user = (await app.t.db.query(`SELECT id, email, phone FROM users WHERE id = $1`, [account.userId])).rows[0];
    expect(user).toEqual({ id: account.userId, email: 'new-inbox@example.com', phone: null });
    expect((await browser.get('/api/auth/me')).status).toBe(401);
    expect((await app.browser().post('/api/auth/login', { email: 'new-inbox@example.com', password: PASSWORD })).status).toBe(401);
    expect((await app.browser().post('/api/auth/login', { email: 'lost-both@example.com', password: PASSWORD })).status).toBe(401);

    // Only the link proves control of the new address: it sets a password and opens the same business.
    const fresh = app.browser();
    expect((await fresh.post('/api/auth/password/reset', { token: link.token, password: 'my recovered password' })).status).toBe(200);
    expect((await fresh.post('/api/auth/login', { email: 'new-inbox@example.com', password: 'my recovered password' })).status).toBe(200);
    const me = (await fresh.get('/api/auth/me')).body;
    expect(me.user.id).toBe(account.userId);
    expect(me.business.id).toBe(businessId);
    expect((await fresh.get('/api/knowledge')).body.items).toHaveLength(1);

    const events = await app.t.db.query<{ event: string; actor: string; details: Record<string, unknown> | null }>(
      `SELECT event, actor, details FROM account_events WHERE user_id = $1 ORDER BY id`,
      [account.userId],
    );
    expect(events.rows.map((e) => [e.event, e.actor])).toEqual([
      ['recovery_started', 'operator'],
      ['recovery_completed', 'operator'],
      ['password_reset', 'public'],
    ]);
    expect(events.rows[0].details).toMatchObject({ operator: 'Test operator', noticeProviderId: 'email_test' });
    expect(events.rows[1].details).toMatchObject({ linkProviderId: 'email_test' });
    expect(JSON.stringify(events.rows)).not.toContain(link.token!);
  });

  it('records nothing if the provider does not accept the notice to the current address', async () => {
    const { account } = await ownerAccount('notice-refused@example.com');
    await expect(start(account.userId, 'notice-new@example.com', mailer(refused))).rejects.toThrow(/did not accept the notice/);
    expect((await findAccount(app.t.db, { email: 'notice-refused@example.com' }))!.openRecovery).toBeNull();
    const events = await app.t.db.query(`SELECT 1 FROM account_events WHERE user_id = $1`, [account.userId]);
    expect(events.rowCount).toBe(0);
  });

  it('changes nothing if the provider does not accept the reset link', async () => {
    const { browser, account } = await ownerAccount('link-refused@example.com');
    const recovery = await start(account.userId, 'link-new@example.com');
    await expect(completeRecovery(app.t.db, { id: recovery.id, now: hoursLater(80), sendLink: mailer(refused).sendLink })).rejects.toThrow(/did not accept the email/);
    const user = (await app.t.db.query(`SELECT email FROM users WHERE id = $1`, [account.userId])).rows[0];
    expect(user.email).toBe('link-refused@example.com');
    expect((await browser.get('/api/auth/me')).status).toBe(200);
    expect((await findAccount(app.t.db, { userId: account.userId }))!.openRecovery?.id).toBe(recovery.id);
    expect((await app.t.db.query(`SELECT 1 FROM password_reset_tokens WHERE user_id = $1`, [account.userId])).rowCount).toBe(0);
  });

  it('refuses to act on a different account from the one the operator checked', async () => {
    const { account } = await ownerAccount('checked@example.com');
    const { account: other } = await ownerAccount('not-checked@example.com');
    const recovery = await start(account.userId, 'checked-new@example.com');
    await expect(completeRecovery(app.t.db, { id: recovery.id, now: hoursLater(80), expectedUserId: other.userId, sendLink: mailer().sendLink })).rejects.toThrow(
      /belongs to account/,
    );
    await expect(cancelRecovery(app.t.db, { id: recovery.id, operator: 'Op', now: clock, expectedUserId: other.userId })).rejects.toThrow(/belongs to account/);
    expect((await findAccount(app.t.db, { userId: account.userId }))!.openRecovery?.id).toBe(recovery.id);
  });

  it(`needs a waiting period of at least ${MIN_HOLD_HOURS} hours and a description of the identity check`, async () => {
    const { account } = await ownerAccount('short-hold@example.com');
    await expect(start(account.userId, 'x1@example.com', mailer(), { holdHours: 1 })).rejects.toThrow(/at least 24 hours/);
    await expect(start(account.userId, 'x2@example.com', mailer(), { evidence: 'ok' })).rejects.toThrow(RecoveryError);
  });

  it('refuses an email that another account already uses', async () => {
    const { account } = await ownerAccount('wants-taken@example.com');
    await ownerAccount('already-taken@example.com');
    await expect(start(account.userId, 'already-taken@example.com')).rejects.toThrow(/Another account already uses/);
  });

  it('allows one open recovery per account, and a cancelled one cannot be completed', async () => {
    const { account } = await ownerAccount('one-open@example.com');
    const first = await start(account.userId, 'first@example.com');
    await expect(start(account.userId, 'second@example.com')).rejects.toThrow(/already has an open recovery/);
    await cancelRecovery(app.t.db, { id: first.id, operator: 'Op', now: clock, expectedUserId: account.userId });
    await expect(completeRecovery(app.t.db, { id: first.id, now: hoursLater(100), sendLink: mailer().sendLink })).rejects.toThrow(/no open recovery/);
    const user = (await app.t.db.query(`SELECT email FROM users WHERE id = $1`, [account.userId])).rows[0];
    expect(user.email).toBe('one-open@example.com');
  });

  it('rejects ids that are not UUIDs before touching the database', async () => {
    await expect(completeRecovery(app.t.db, { id: '1; DROP TABLE users; --', now: clock, sendLink: mailer().sendLink })).rejects.toThrow(/must be a UUID/);
    await expect(findAccount(app.t.db, { userId: 'not-a-uuid' })).rejects.toThrow(RecoveryError);
  });
});
