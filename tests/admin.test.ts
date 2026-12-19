import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AdminAccessError, grantAdmin, listAdmins, revokeAdmin } from '../src/server/account/admins.ts';
import { createRouter } from '../src/server/app.ts';
import { ORIGIN, createTestApp, type Browser, type TestApp } from './helpers/app.ts';
import { PASSWORD, createClinic, ist, phoneCall, signInAsAdmin, signInAsOwnerOf, type TestClinic } from './helpers/booking.ts';

/**
 * Kartha's admin dashboard: who may use it, managing clinics, their access and owners, and the same
 * doctors, calendars and bookings as the clinic's own dashboard, on the same database as the phone menu.
 */
let app: TestApp;
let clock = ist('2026-10-15 09:00'); // a Thursday morning
let admin: Browser;
beforeAll(async () => {
  app = await createTestApp({ now: () => clock });
  admin = await signInAsAdmin(app, 'admin@kartha.example', 'Kartha Admin');
});
afterEach(async () => {
  await app.settle();
});
afterAll(async () => {
  await app?.stop();
});

const THURSDAY = '2026-10-15';
const FRIDAY = '2026-10-16';
let counter = 0;

async function clinicWithOwner(): Promise<{ clinic: TestClinic; owner: Browser; doctorId: string }> {
  const clinic = await createClinic(app.t.db);
  const owner = await signInAsOwnerOf(app, clinic.businessId, `admin-suite-owner-${++counter}@clinic.example`, 'Clinic Owner');
  return { clinic, owner, doctorId: Object.values(clinic.doctors)[0] };
}
const base = (clinic: { businessId: string }) => `/api/admin/clinics/${clinic.businessId}`;

describe('who may use the admin dashboard', () => {
  it('lets the admin in, and refuses clinic users and visitors on every admin route, whatever the clinic', async () => {
    clock = ist('2026-10-15 09:00');
    const { clinic, owner } = await clinicWithOwner();
    expect((await admin.get('/api/admin/session')).body.user).toMatchObject({ email: 'admin@kartha.example' });
    const visitor = app.browser();
    const routes = createRouter()
      .list()
      .filter((r) => r.path.startsWith('/api/admin'));
    expect(routes.length).toBeGreaterThanOrEqual(26); // the admin's own routes and every clinic route under them
    for (const route of routes) {
      const path = route.path
        .replace(':businessId', clinic.businessId)
        .replace(/:(id|inviteId)/, '00000000-0000-4000-8000-000000000000');
      const body = route.method === 'GET' || route.method === 'DELETE' ? undefined : {};
      const anonymous = await visitor.call(route.method, path, body);
      expect([anonymous.status, anonymous.body.error.code], `${route.method} ${route.path} as a visitor`).toEqual([401, 'unauthenticated']);
      const clinicUser = await owner.call(route.method, path, body);
      expect([clinicUser.status, clinicUser.body.error.code], `${route.method} ${route.path} as the clinic's owner`).toEqual([403, 'forbidden']);
    }
  });

  it('never makes a new account an admin, and gives the grant tool the only say', async () => {
    const fresh = app.browser();
    await fresh.post('/api/auth/signup', { name: 'Hopeful', email: 'hopeful@clinic.example', password: PASSWORD, signupCode: 'test-invite-code-123' });
    expect((await fresh.get('/api/auth/me')).body.user.isAdmin).toBe(false);
    expect((await fresh.get('/api/admin/clinics')).status).toBe(403);
    // The settings routes ignore anything that looks like a role.
    await fresh.post('/api/business', { name: 'Hopeful Clinic', category: 'clinic' });
    await fresh.patch('/api/business', { isAdmin: true, role: 'admin' });
    expect((await fresh.get('/api/admin/clinics')).status).toBe(403);

    await expect(grantAdmin(app.t.db, { email: 'nobody@clinic.example', operator: 'Op', now: clock })).rejects.toThrow(AdminAccessError);
    await expect(grantAdmin(app.t.db, { email: 'hopeful@clinic.example', operator: ' ', now: clock })).rejects.toThrow(/Name the operator/);
    await grantAdmin(app.t.db, { email: 'Hopeful@Clinic.example', operator: 'Operator', now: clock });
    expect((await fresh.get('/api/admin/clinics')).status).toBe(200);
    await expect(grantAdmin(app.t.db, { email: 'hopeful@clinic.example', operator: 'Operator', now: clock })).rejects.toThrow(/already an admin/);
    expect((await listAdmins(app.t.db)).map((a) => a.email)).toContain('hopeful@clinic.example');
    await revokeAdmin(app.t.db, { email: 'hopeful@clinic.example', operator: 'Operator', now: clock });
    expect((await fresh.get('/api/admin/clinics')).status).toBe(403); // at once, on the same session
    const history = await app.t.db.query(
      `SELECT e.event, e.actor, e.details FROM account_events e JOIN users u ON u.id = e.user_id WHERE u.email = 'hopeful@clinic.example' ORDER BY e.id`,
    );
    expect(history.rows).toEqual([
      { event: 'admin_granted', actor: 'operator', details: { operator: 'Operator' } },
      { event: 'admin_revoked', actor: 'operator', details: { operator: 'Operator' } },
    ]);
  });

  it('asks an admin to sign in again after 12 hours', async () => {
    clock = ist('2026-10-15 09:00');
    const fresh = await signInAsAdmin(app, `short-session-${++counter}@kartha.example`);
    clock = ist('2026-10-15 20:59');
    expect((await fresh.get('/api/admin/clinics')).status).toBe(200);
    clock = ist('2026-10-15 21:01');
    const expired = await fresh.get('/api/admin/clinics');
    expect([expired.status, expired.body.error.code]).toEqual([401, 'reauthentication_required']);
    expect((await fresh.post('/api/auth/login', { email: `short-session-${counter}@kartha.example`, password: PASSWORD })).status).toBe(200);
    expect((await fresh.get('/api/admin/clinics')).status).toBe(200);
    clock = ist('2026-10-15 09:00');
  });
});

describe('managing clinics', () => {
  it('adds a clinic with its name, phone and email, and edits its details and phone booking settings', async () => {
    const created = await admin.post('/api/admin/clinics', { name: 'Green Valley Clinic (test)', city: 'Mysuru', contactPhone: '0821 200 0000', contactEmail: 'Desk@GreenValley.example' });
    expect(created.status).toBe(201);
    const clinic = created.body.clinic;
    expect(clinic).toMatchObject({
      name: 'Green Valley Clinic (test)',
      category: 'clinic',
      city: 'Mysuru',
      contactPhone: '+918212000000',
      contactEmail: 'desk@greenvalley.example',
      deactivatedAt: null,
      doctors: { active: 0, total: 0 },
      owners: 0,
      booking: { enabled: false, exophone: null },
    });
    expect((await admin.post('/api/admin/clinics', { name: '' })).status).toBe(400);
    // '+0…' is refused as a field error (it used to reach the database's CHECK and fail with a 500).
    const noCountry = await admin.post('/api/admin/clinics', { name: 'Zero Clinic (test)', contactPhone: '+0123456789' });
    expect(noCountry.status).toBe(400);
    expect(noCountry.body.error.fields.contactPhone).toBeDefined();
    expect((await admin.get('/api/admin/clinics?q=green valley')).body.clinics.map((c: { id: string }) => c.id)).toEqual([clinic.id]);

    const path = `/api/admin/clinics/${clinic.id}`;
    expect((await admin.patch(path, { name: 'Green Valley Clinic', contactEmail: '' })).body.clinic).toMatchObject({ name: 'Green Valley Clinic', contactEmail: null });
    const noNumbers = await admin.patch(path, { bookingEnabled: true });
    expect(noNumbers.status).toBe(400);
    expect(noNumbers.body.error.fields.bookingEnabled).toBeDefined();
    expect((await admin.patch(path, { exophone: '12345' })).status).toBe(400);
    const enabled = await admin.patch(path, { exophone: '080 4700 0999', receptionPhone: '98000 00999', bookingEnabled: true, bookingDays: 3 });
    expect(enabled.body.clinic.booking).toMatchObject({ enabled: true, exophone: '+918047000999', receptionPhone: '+919800000999', days: 3 });
    const other = await createClinic(app.t.db);
    const clash = await admin.patch(`/api/admin/clinics/${other.businessId}`, { exophone: '+918047000999' });
    expect([clash.status, clash.body.error.code]).toEqual([409, 'exophone_taken']);
    expect((await admin.get('/api/admin/clinics/00000000-0000-4000-8000-000000000000')).status).toBe(404);

    const audit = await app.t.db.query(`SELECT action, actor, details FROM audit_events WHERE business_id = $1 ORDER BY id`, [clinic.id]);
    expect(audit.rows.map((r) => [r.action, r.actor])).toEqual([
      ['clinic_created', 'admin'],
      ['clinic_updated', 'admin'],
      ['booking_settings_changed', 'admin'],
    ]);
    expect(audit.rows[2].details).toEqual({ fields: ['bookingEnabled', 'exophone', 'receptionPhone', 'bookingDays'] });
  });

  it("deactivates a clinic: its users are refused even on a live session, calls and chats aren't served, and nothing is lost", async () => {
    clock = ist('2026-10-15 18:05');
    const { clinic, owner, doctorId } = await clinicWithOwner();
    await app.t.db.query(`UPDATE businesses SET chat_enabled = true WHERE id = $1`, [clinic.businessId]);
    const booking = (await owner.post('/api/appointments', { doctorId, date: FRIDAY, token: 2, status: 'booked', patientName: 'Stays' })).body.appointment;

    const off = await admin.post(`${base(clinic)}/deactivate`, { reason: 'Subscription paused' });
    expect(off.status).toBe(200);
    expect(off.body.clinic).toMatchObject({ deactivatedAt: clock.toISOString(), deactivationReason: 'Subscription paused' });
    expect((await admin.post(`${base(clinic)}/deactivate`, {})).body.error.code).toBe('already_deactivated');

    for (const [method, path] of [
      ['GET', '/api/overview'],
      ['GET', '/api/doctors'],
      ['GET', `/api/doctors/${doctorId}/slots`],
      ['POST', '/api/appointments'],
      ['POST', `/api/appointments/${booking.id}/cancel`],
      ['PATCH', '/api/business'],
      ['GET', '/api/knowledge'],
      ['POST', '/api/account/password'],
    ]) {
      const res = await owner.call(method, path, method === 'GET' ? undefined : {});
      expect([res.status, res.body.error.code], `${method} ${path}`).toEqual([403, 'clinic_deactivated']);
    }
    const me = await owner.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.business).toMatchObject({ id: clinic.businessId, deactivated: true });
    expect(me.body.business.deactivationReason).toBeUndefined(); // the reason is for Kartha only
    // A new call isn't served: the greeting fails, so Exotel takes the flow's failure branch (in the
    // real flows a fixed Connect to reception; the test runner has no call to connect, so it hangs up).
    const call = await phoneCall(app, clinic, ['1', '1', '']);
    expect(call.events[0]).toEqual({ type: 'failed', step: 'menu', status: 404 });
    expect(call.end).toEqual({ type: 'hangup', reason: 'no_reception' });
    expect((await app.t.db.query(`SELECT 1 FROM appointments WHERE business_id = $1`, [clinic.businessId])).rowCount).toBe(1);
    const chat = await app.browser().post('/api/public/chat', { businessKey: clinic.publicKey, message: 'Hello' });
    expect([chat.status, chat.body.error.code]).toEqual([403, 'chat_disabled']);

    // The admin still sees and manages everything; the booking is untouched.
    expect((await admin.get(`${base(clinic)}/doctors`)).body.doctors).toHaveLength(1);
    expect((await admin.get(`${base(clinic)}/appointments/${booking.id}`)).body.appointment).toMatchObject({ status: 'booked', patientName: 'Stays' });

    const on = await admin.post(`${base(clinic)}/reactivate`, {});
    expect(on.body.clinic).toMatchObject({ deactivatedAt: null, deactivationReason: null });
    expect((await admin.post(`${base(clinic)}/reactivate`, {})).body.error.code).toBe('not_deactivated');
    const back = await owner.get(`/api/doctors/${doctorId}/slots?from=${FRIDAY}`);
    expect(back.status).toBe(200);
    expect(back.body.days[0].slots[1]).toMatchObject({ status: 'booked', appointment: { id: booking.id } });
    expect((await phoneCall(app, clinic, ['1', '1', ''])).heard[1]).toContain('number 18');
    const audit = await app.t.db.query(`SELECT action FROM audit_events WHERE business_id = $1 ORDER BY id`, [clinic.businessId]);
    expect(audit.rows.map((r) => r.action)).toEqual(['clinic_deactivated', 'clinic_reactivated']);
  });

  it('lets a deactivated clinic user still sign out everywhere', async () => {
    const { clinic, owner } = await clinicWithOwner();
    await admin.post(`${base(clinic)}/deactivate`, {});
    expect((await owner.post('/api/account/sessions/revoke')).status).toBe(200);
    expect((await owner.get('/api/auth/me')).status).toBe(401);
  });
});

describe("invitations for a clinic's owner", () => {
  it('creates a single-use link (stored only as a hash) with which the owner chooses their own password', async () => {
    clock = ist('2026-10-15 09:00');
    const clinic = (await admin.post('/api/admin/clinics', { name: 'Invited Clinic (test)' })).body.clinic;
    const invited = await admin.post(`/api/admin/clinics/${clinic.id}/invites`, { email: 'New.Owner@Clinic.example' });
    expect(invited.status).toBe(201);
    expect(invited.body).toMatchObject({ invite: { email: 'new.owner@clinic.example', status: 'pending' }, emailRequested: true });
    const token: string = invited.body.token;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await app.t.db.query(`SELECT token_hash FROM clinic_invites WHERE business_id = $1`, [clinic.id]);
    expect(JSON.stringify(stored.rows)).not.toContain(token);
    await app.settle();
    expect(app.email.to('new.owner@clinic.example').at(-1)!.body.text).toContain(`https://kartha.test/app/accept-invite#token=${token}`);

    const visitor = app.browser();
    expect((await visitor.post('/api/auth/invite/check', { token })).body.invite).toMatchObject({ email: 'new.owner@clinic.example', clinicName: 'Invited Clinic (test)' });
    expect((await visitor.post('/api/auth/invite/accept', { token, name: 'Nisha', password: 'short' })).status).toBe(400);
    const accepted = await visitor.post('/api/auth/invite/accept', { token, name: 'Nisha', password: 'my own long password' });
    expect(accepted.status).toBe(201);
    const me = (await visitor.get('/api/auth/me')).body;
    expect(me).toMatchObject({ user: { email: 'new.owner@clinic.example', name: 'Nisha', isAdmin: false }, business: { id: clinic.id } });
    expect((await app.browser().post('/api/auth/login', { email: 'new.owner@clinic.example', password: 'my own long password' })).status).toBe(200);

    const again = await app.browser().post('/api/auth/invite/accept', { token, name: 'Someone', password: 'another long password' });
    expect([again.status, again.body.error.code]).toEqual([400, 'invalid_invite']);
    const detail = (await admin.get(`/api/admin/clinics/${clinic.id}`)).body;
    expect(detail.owners.map((o: { email: string }) => o.email)).toEqual(['new.owner@clinic.example']);
    expect(detail.invites[0]).toMatchObject({ status: 'accepted' });
  });

  it('accepts only the newest, unexpired, unwithdrawn link, and leaves it usable when the email already has an account', async () => {
    clock = ist('2026-10-15 09:00');
    const clinic = (await admin.post('/api/admin/clinics', { name: 'Second Invite Clinic (test)' })).body.clinic;
    const invite = (email: string) => admin.post(`/api/admin/clinics/${clinic.id}/invites`, { email });
    const accept = (token: string, password = 'a long enough password') => app.browser().post('/api/auth/invite/accept', { token, name: 'Owner', password });

    const first = (await invite('owner2@clinic.example')).body;
    const second = (await invite('owner2@clinic.example')).body;
    expect((await accept(first.token)).body.error.code).toBe('invalid_invite'); // replaced by the newer link
    const withdrawn = await admin.post(`/api/admin/clinics/${clinic.id}/invites/${second.invite.id}/revoke`, {});
    expect(withdrawn.body.invite.status).toBe('revoked');
    expect((await accept(second.token)).body.error.code).toBe('invalid_invite');

    const late = (await invite('owner2@clinic.example')).body;
    clock = ist('2026-10-22 09:01'); // seven days and a minute later
    expect((await accept(late.token)).body.error.code).toBe('invalid_invite');
    clock = ist('2026-10-15 09:00');

    await app.browser().post('/api/auth/signup', { name: 'Taken', email: 'taken@clinic.example', password: PASSWORD, signupCode: 'test-invite-code-123' });
    const clash = (await invite('taken@clinic.example')).body;
    const refused = await accept(clash.token);
    expect([refused.status, refused.body.error.code]).toEqual([409, 'email_taken']);
    expect((await app.browser().post('/api/auth/invite/check', { token: clash.token })).status).toBe(200); // nothing was used up
  });
});

describe("a clinic's doctors, calendar and bookings from the admin dashboard", () => {
  it('manages doctors and weekly hours for any clinic, and the clinic sees the same thing', async () => {
    clock = ist('2026-10-15 09:00');
    const { clinic, owner } = await clinicWithOwner();
    const added = await admin.post(`${base(clinic)}/doctors`, { name: 'Dr. Admin Added', specialty: 'Dentist' });
    expect(added.status).toBe(201);
    expect(added.body.doctor.menuKey).toBe(2);
    const hours = [{ weekday: 4, start: '09:00', end: '10:00' }];
    expect((await admin.call('PUT', `${base(clinic)}/doctors/${added.body.doctor.id}/schedule`, { hours, slotMinutes: 20 })).status).toBe(200);
    const seen = (await owner.get('/api/doctors')).body.doctors.find((d: { id: string }) => d.id === added.body.doctor.id);
    expect(seen).toMatchObject({ name: 'Dr. Admin Added', slotMinutes: 20, hours: [{ weekday: 4, start: '09:00', end: '10:00' }] });
    expect((await admin.get(`/api/admin/clinics/${clinic.businessId}`)).body.clinic.doctors).toEqual({ active: 2, total: 2 });
    const audit = await app.t.db.query(`SELECT action, actor FROM audit_events WHERE business_id = $1 ORDER BY id`, [clinic.businessId]);
    expect(audit.rows).toEqual([
      { action: 'doctor_added', actor: 'admin' },
      { action: 'schedule_changed', actor: 'admin' },
    ]);
  });

  it("books, pre-books, confirms and cancels on a clinic's calendar, and the clinic and the phone menu see each change", async () => {
    clock = ist('2026-10-15 18:05');
    const { clinic, owner, doctorId } = await clinicWithOwner();
    // The admin pre-books 18 and books 19: the phone menu then offers 20.
    const pre = await admin.post(`${base(clinic)}/appointments`, { doctorId, date: THURSDAY, token: 18, status: 'prebooked', patientName: 'Admin hold' });
    expect(pre.status).toBe(201);
    expect(pre.body.appointment).toMatchObject({ channel: 'admin', status: 'prebooked' });
    const booked = (await admin.post(`${base(clinic)}/appointments`, { doctorId, date: THURSDAY, token: 19, status: 'booked', phone: '+919845033333' })).body.appointment;
    expect((await phoneCall(app, clinic, ['1', '9'])).heard[1]).toContain('number 20');
    const ownerView = (await owner.get(`/api/doctors/${doctorId}/slots?from=${THURSDAY}`)).body.days[0].slots;
    expect(ownerView[17]).toMatchObject({ status: 'prebooked', appointment: { channel: 'admin', patientName: 'Admin hold' } });
    expect(ownerView[18]).toMatchObject({ status: 'booked', appointment: { phone: '+919845033333' } });

    expect((await admin.post(`${base(clinic)}/appointments/${pre.body.appointment.id}/confirm`)).body.appointment.status).toBe('booked');
    expect((await admin.patch(`${base(clinic)}/appointments/${booked.id}`, { notes: 'Changed by Kartha' })).body.appointment.notes).toBe('Changed by Kartha');
    const cancelled = await admin.post(`${base(clinic)}/appointments/${booked.id}/cancel`, { reason: 'Clinic asked Kartha' });
    expect(cancelled.body.appointment).toMatchObject({ status: 'cancelled', cancelReason: 'Clinic asked Kartha' });
    expect((await phoneCall(app, clinic, ['1', '9'])).heard[1]).toContain('number 19'); // free again for callers

    // The clinic sees who did it as "Kartha"; the admin sees the admin's email.
    const forClinic = (await owner.get(`/api/appointments/${booked.id}`)).body.history.map((h: { event: string; by: string }) => [h.event, h.by]);
    expect(forClinic).toEqual([
      ['created', 'Kartha'],
      ['updated', 'Kartha'],
      ['cancelled', 'Kartha'],
    ]);
    const forAdmin = (await admin.get(`${base(clinic)}/appointments/${booked.id}`)).body.history;
    expect(forAdmin[2]).toMatchObject({ event: 'cancelled', actor: 'admin', by: 'Kartha (admin@kartha.example)' });
    const row = await app.t.db.query(`SELECT a.cancelled_by = u.id AS by_admin FROM appointments a, users u WHERE a.id = $1 AND u.email = 'admin@kartha.example'`, [booked.id]);
    expect(row.rows[0].by_admin).toBe(true);
  });

  it("shows the clinic's own bookings and cancellations, and its activity, to the admin", async () => {
    clock = ist('2026-10-15 09:00');
    const { clinic, owner, doctorId } = await clinicWithOwner();
    const mine = (await owner.post('/api/appointments', { doctorId, date: FRIDAY, token: 4, status: 'booked', patientName: 'Clinic booking' })).body.appointment;
    clock = ist('2026-10-15 09:01');
    await owner.post(`/api/appointments/${mine.id}/cancel`, { reason: 'Rescheduled' });
    clock = ist('2026-10-15 09:02');
    await owner.post('/api/closures', { doctorId, date: FRIDAY, start: '17:00', end: '18:00', reason: 'Meeting' });
    const listed = (await admin.get(`${base(clinic)}/appointments?from=${FRIDAY}&to=${FRIDAY}&show=all`)).body.appointments;
    expect(listed).toEqual([expect.objectContaining({ id: mine.id, status: 'cancelled', cancelReason: 'Rescheduled', doctorName: 'Dr. Ramesh Kumar' })]);
    const slot = (await admin.get(`${base(clinic)}/doctors/${doctorId}/slots?from=${FRIDAY}`)).body.days[0].slots[3];
    expect(slot).toMatchObject({ status: 'cancelled', bookable: true });

    const activity = (await admin.get(`${base(clinic)}/activity`)).body.events;
    expect(activity.map((e: { kind: string; action: string; by: string }) => [e.kind, e.action, e.by])).toEqual([
      ['setup', 'closure_added', 'Clinic Owner (admin-suite-owner-' + counter + '@clinic.example)'],
      ['booking', 'cancelled', 'Clinic Owner (admin-suite-owner-' + counter + '@clinic.example)'],
      ['booking', 'created', 'Clinic Owner (admin-suite-owner-' + counter + '@clinic.example)'],
    ]);
    expect(activity[1].details).toMatchObject({ date: FRIDAY, token: 4, doctor: 'Dr. Ramesh Kumar' });
    expect(JSON.stringify(activity)).not.toContain('Clinic booking'); // no patient details in the activity
  });

  it("keeps one clinic's records away from another's users, and an admin's clinic id must exist", async () => {
    clock = ist('2026-10-15 09:00');
    const a = await clinicWithOwner();
    const b = await clinicWithOwner();
    const ofA = (await a.owner.post('/api/appointments', { doctorId: a.doctorId, date: FRIDAY, token: 1, status: 'booked' })).body.appointment;
    // B's owner names A's doctor and booking: they behave like ids that don't exist.
    expect((await b.owner.get(`/api/doctors/${a.doctorId}/slots`)).status).toBe(404);
    expect((await b.owner.post('/api/appointments', { doctorId: a.doctorId, date: FRIDAY, token: 2, status: 'booked' })).status).toBe(404);
    expect((await b.owner.post(`/api/appointments/${ofA.id}/cancel`, {})).status).toBe(404);
    expect((await b.owner.get(`/api/admin/clinics/${a.clinic.businessId}/appointments/${ofA.id}`)).status).toBe(403);
    // An admin URL with one clinic's id and another clinic's booking finds nothing either.
    expect((await admin.post(`${base(b.clinic)}/appointments/${ofA.id}/cancel`, {})).status).toBe(404);
    expect((await admin.get(`${base(a.clinic)}/appointments/${ofA.id}`)).body.appointment.status).toBe('booked');
    expect((await admin.get(`/api/admin/clinics/not-a-uuid/doctors`)).status).toBe(404);
  });
});

describe('the admin page', () => {
  it('is only a shell: its data comes from the API, which refuses a request without an admin session', async () => {
    const res = await app.handler(new Request(`${ORIGIN}/api/admin/clinics`, { headers: { origin: ORIGIN } }));
    expect(res.status).toBe(401);
  });
});
