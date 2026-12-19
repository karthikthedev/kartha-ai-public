import { useCallback, useEffect, useId, useState, type SyntheticEvent } from 'react';
import { appointmentStatusLabels, auditActionLabels, type AppointmentStatus, type AuditAction } from '../../shared/domain';
import { api, ApiError, formatDateTime, formatPhone } from '../app/api';
import '../app/app.css';
import BookingsPanel from '../app/clinic/BookingsPanel';
import CalendarPanel from '../app/clinic/CalendarPanel';
import DoctorsPanel from '../app/clinic/DoctorsPanel';
import { shortDate } from '../app/clinic/format';
import OverviewPanel from '../app/clinic/OverviewPanel';
import { Modal, Notice } from '../app/clinic/ui';
import ClinicSettings from './ClinicSettings';
import type { ActivityEvent, AdminClinic, ClinicDetail } from './types';

const SECTIONS = [
  { id: 'overview', label: 'Overview' },
  { id: 'calendar', label: 'Calendar' },
  { id: 'bookings', label: 'Bookings' },
  { id: 'doctors', label: 'Doctors' },
  { id: 'clinic', label: 'Clinic and access' },
  { id: 'activity', label: 'Activity' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

/** `#clinic/<id>/<section>/<detail…>`, or the list of clinics. */
function readHash(): { clinicId: string | null; section: SectionId; detail: string | null } {
  const [page, clinicId, section, ...rest] = window.location.hash.replace(/^#/, '').split('/');
  if (page !== 'clinic' || !clinicId) return { clinicId: null, section: 'overview', detail: null };
  const known = SECTIONS.some((s) => s.id === section);
  return { clinicId, section: known ? (section as SectionId) : 'overview', detail: known && rest.length ? rest.join('/') : null };
}

type Session = { user: { name: string; email: string }; signInAgainAt: string };

/**
 * Kartha's admin dashboard at /admin. The page itself holds nothing: everything comes from
 * /api/admin, which answers only a signed-in admin, so this component just shows what it is given
 * (or why it was refused).
 */
export default function AdminApp() {
  const [session, setSession] = useState<Session | null>(null);
  const [refusal, setRefusal] = useState<'forbidden' | 'reauthenticate' | 'error' | null>(null);
  const [error, setError] = useState('');
  const [route, setRoute] = useState(readHash);

  useEffect(() => {
    const onHash = () => setRoute(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    api<Session>('GET', '/api/admin/session')
      .then(setSession)
      .catch((e) => {
        if (e instanceof ApiError && e.code === 'unauthenticated') window.location.replace('/app/login?next=/admin');
        else if (e instanceof ApiError && e.code === 'reauthentication_required') setRefusal('reauthenticate');
        else if (e instanceof ApiError && e.status === 403) setRefusal('forbidden');
        else {
          setRefusal('error');
          setError(e instanceof ApiError ? e.message : 'The admin dashboard could not be loaded.');
        }
      });
  }, []);

  async function signOut(then = '/app/login') {
    await api('POST', '/api/auth/logout').catch(() => undefined);
    window.location.assign(then);
  }

  if (refusal === 'forbidden') {
    return (
      <div className="kapp kapp--narrow">
        <h2 className="kapp__title">Not available</h2>
        <p>This area is only for Kartha administrators.</p>
        <p>
          <a href="/app">Go to your clinic dashboard</a>
        </p>
      </div>
    );
  }
  if (refusal === 'reauthenticate') {
    return (
      <div className="kapp kapp--narrow">
        <h2 className="kapp__title">Please sign in again</h2>
        <p>For your security, an admin session lasts 12 hours. Sign in again to keep working.</p>
        <button type="button" className="btn btn--primary" onClick={() => signOut('/app/login?next=/admin')}>
          Sign in again
        </button>
      </div>
    );
  }
  if (refusal === 'error') return <Notice message={error} tone="error" />;
  if (!session) {
    return (
      <p className="kapp__state" role="status">
        Loading the admin dashboard…
      </p>
    );
  }

  return (
    <div className="kapp kadmin">
      <div className="kapp__top">
        <div>
          <p className="eyebrow">Kartha admin</p>
          <h2 className="kapp__title">{route.clinicId ? 'Clinic' : 'Clinics'}</h2>
        </div>
        <div className="kapp__account">
          <span className="text-sm muted">
            {session.user.email} · sign in again after {formatDateTime(session.signInAgainAt)}
          </span>
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => signOut()}>
            Sign out
          </button>
        </div>
      </div>
      {route.clinicId ? <ClinicView key={route.clinicId} clinicId={route.clinicId} section={route.section} detail={route.detail} /> : <ClinicList />}
    </div>
  );
}

function ClinicList() {
  const id = useId();
  const [clinics, setClinics] = useState<AdminClinic[] | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);

  const load = useCallback(() => {
    api<{ clinics: AdminClinic[] }>('GET', `/api/admin/clinics?q=${encodeURIComponent(query)}`)
      .then((r) => {
        setClinics(r.clinics);
        setError('');
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the clinics.'));
  }, [query]);
  useEffect(() => {
    const timer = window.setTimeout(load, 250);
    return () => window.clearTimeout(timer);
  }, [load]);

  return (
    <div className="kclinics">
      <div className="kpanel__head">
        <div className="kfield kfield--inline">
          <label htmlFor={`${id}-q`}>Search</label>
          <input id={`${id}-q`} type="search" value={query} placeholder="Name, city or email" onChange={(e) => setQuery(e.target.value)} />
        </div>
        <button type="button" className="btn btn--primary btn--sm" onClick={() => setAdding(true)}>
          Add a clinic
        </button>
      </div>
      <Notice message={error} tone="error" />
      {clinics === null && !error && <p role="status">Loading clinics…</p>}
      {clinics?.length === 0 && <p className="kempty">No clinics{query ? ' match that search' : ' yet'}.</p>}
      {clinics && clinics.length > 0 && (
        <ul className="kclinic-list">
          {clinics.map((c) => (
            <li key={c.id}>
              <a className={`card kclinic${c.deactivatedAt ? ' is-off' : ''}`} href={`#clinic/${c.id}/overview`}>
                <span className="kclinic__name">
                  <strong>{c.name}</strong>
                  {c.city && <span className="muted"> · {c.city}</span>}
                </span>
                <span className={`kbadge${c.deactivatedAt ? ' kbadge--alert' : ' kbadge--ok'}`}>{c.deactivatedAt ? 'Deactivated' : 'Active'}</span>
                <span className="kclinic__facts text-sm muted">
                  {c.doctors.active} active doctor{c.doctors.active === 1 ? '' : 's'}
                  {c.doctors.total > c.doctors.active ? ` (${c.doctors.total} in all)` : ''} · {c.upcomingBookings} upcoming booking{c.upcomingBookings === 1 ? '' : 's'} ·{' '}
                  {c.owners} owner{c.owners === 1 ? '' : 's'}
                  {c.pendingInvites ? `, ${c.pendingInvites} invited` : ''} · phone booking {c.booking.enabled ? 'on' : 'off'}
                  {c.contactPhone ? ` · ${formatPhone(c.contactPhone)}` : ''}
                  {c.contactEmail ? ` · ${c.contactEmail}` : ''}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {adding && <AddClinic onClose={() => setAdding(false)} />}
    </div>
  );
}

function AddClinic({ onClose }: { onClose: () => void }) {
  const id = useId();
  const [form, setForm] = useState({ name: '', city: '', contactPhone: '', contactEmail: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    setMessage('');
    try {
      const res = await api<{ clinic: AdminClinic }>('POST', '/api/admin/clinics', form);
      window.location.hash = `clinic/${res.clinic.id}/clinic`;
    } catch (e) {
      if (e instanceof ApiError) {
        setErrors(e.fields);
        setMessage(e.message);
      } else setMessage('Could not add the clinic.');
      setBusy(false);
    }
  }

  const field = (name: keyof typeof form, label: string, type = 'text', hint?: string) => (
    <div className="kfield">
      <label htmlFor={`${id}-${name}`}>{label}</label>
      <input id={`${id}-${name}`} type={type} value={form[name]} onChange={(e) => setForm({ ...form, [name]: e.target.value })} aria-invalid={errors[name] ? true : undefined} />
      {(errors[name] || hint) && <p className={errors[name] ? 'kfield__error' : 'kfield__hint'}>{errors[name] ?? hint}</p>}
    </div>
  );

  return (
    <Modal open title="Add a clinic" onClose={onClose}>
      <form className="kform" onSubmit={submit} noValidate>
        {field('name', 'Clinic name')}
        {field('city', 'City (optional)')}
        {field('contactPhone', 'Clinic phone number (optional)', 'tel')}
        {field('contactEmail', 'Clinic email (optional)', 'email', 'You can invite its owner by email on the next screen.')}
        <Notice message={message} tone="error" />
        <div className="kform__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            Add clinic
          </button>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ClinicView({ clinicId, section, detail }: { clinicId: string; section: SectionId; detail: string | null }) {
  const [data, setData] = useState<ClinicDetail | null>(null);
  const [error, setError] = useState('');
  const base = `/api/admin/clinics/${clinicId}`;

  const load = useCallback(() => {
    api<ClinicDetail>('GET', base)
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the clinic.'));
  }, [base]);
  useEffect(load, [load]);

  const link = useCallback((to: string, extra?: string) => `#clinic/${clinicId}/${to}${extra ? `/${extra}` : ''}`, [clinicId]);
  const rememberCalendar = useCallback((d: string) => window.history.replaceState(null, '', `#clinic/${clinicId}/calendar/${d}`), [clinicId]);

  if (!data) return error ? <Notice message={error} tone="error" /> : <p role="status">Loading the clinic…</p>;
  const { clinic } = data;
  return (
    <div className="kapp">
      <p className="text-sm">
        <a href="#clinics">‹ All clinics</a>
      </p>
      <div className="kclinic__title">
        <h3 className="h2">{clinic.name}</h3>
        <span className={`kbadge${clinic.deactivatedAt ? ' kbadge--alert' : ' kbadge--ok'}`}>{clinic.deactivatedAt ? 'Deactivated' : 'Active'}</span>
        <span className="text-sm muted">
          {clinic.doctors.active} active of {clinic.doctors.total} doctor{clinic.doctors.total === 1 ? '' : 's'}
        </span>
      </div>
      {clinic.deactivatedAt && (
        <p className="kform__message kform__message--error" role="status">
          This clinic is deactivated: its users can’t use their dashboard. You can still manage everything here.
        </p>
      )}
      <nav className="kapp__nav" aria-label="Clinic sections">
        {SECTIONS.map((s) => (
          <a key={s.id} href={link(s.id)} aria-current={section === s.id ? 'page' : undefined}>
            {s.label}
          </a>
        ))}
      </nav>
      <section className="kapp__panel" aria-label={SECTIONS.find((s) => s.id === section)?.label}>
        {section === 'overview' && <OverviewPanel base={base} timezone={clinic.timezone} link={link} />}
        {section === 'calendar' && <CalendarPanel key={detail ?? ''} base={base} detail={detail} onNavigate={rememberCalendar} />}
        {section === 'bookings' && <BookingsPanel base={base} timezone={clinic.timezone} />}
        {section === 'doctors' && <DoctorsPanel base={base} />}
        {section === 'clinic' && <ClinicSettings detail={data} onChanged={(updated) => (updated ? setData({ ...data, clinic: updated }) : load())} />}
        {section === 'activity' && <ActivityPanel base={base} />}
      </section>
    </div>
  );
}

const describeEvent = (e: ActivityEvent) => {
  if (e.kind === 'booking') {
    const d = e.details ?? {};
    const what = { created: 'Booking made', confirmed: 'Pre-booking confirmed', updated: 'Booking details changed', cancelled: 'Booking cancelled' }[e.action] ?? e.action;
    const status = d.status === 'prebooked' ? ` (${appointmentStatusLabels[d.status as AppointmentStatus].toLowerCase()})` : '';
    return `${what}${status}: ${d.doctor ?? ''}, ${typeof d.date === 'string' ? shortDate(d.date) : ''}, token ${d.token ?? ''}`;
  }
  return auditActionLabels[e.action as AuditAction] ?? e.action;
};

function ActivityPanel({ base }: { base: string }) {
  const [events, setEvents] = useState<ActivityEvent[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ events: ActivityEvent[] }>('GET', `${base}/activity`)
      .then((r) => setEvents(r.events))
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the activity.'));
  }, [base]);
  if (!events) return error ? <Notice message={error} tone="error" /> : <p role="status">Loading activity…</p>;
  if (!events.length) return <p className="kempty">Nothing has happened here yet.</p>;
  return (
    <ol className="kactivity">
      {events.map((e, i) => (
        <li key={i}>
          <span className="kactivity__when">{formatDateTime(e.at)}</span>
          <span className="kactivity__what">{describeEvent(e)}</span>
          <span className="kactivity__who muted">{e.by}</span>
        </li>
      ))}
    </ol>
  );
}
