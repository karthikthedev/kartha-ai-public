import { useCallback, useEffect, useState } from 'react';
import { site } from '../../config/site';
import AccountSettings from './AccountSettings';
import { api, ApiError, type Business, type Me } from './api';
import BookingsPanel from './clinic/BookingsPanel';
import CalendarPanel from './clinic/CalendarPanel';
import DoctorsPanel from './clinic/DoctorsPanel';
import OverviewPanel from './clinic/OverviewPanel';
import Onboarding from './Onboarding';
import SettingsPanel from './SettingsPanel';
import './app.css';

const SECTIONS = [
  { id: 'overview', label: 'Overview' },
  { id: 'calendar', label: 'Calendar' },
  { id: 'bookings', label: 'Bookings' },
  { id: 'doctors', label: 'Doctors' },
  { id: 'settings', label: 'Settings' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

/** `#calendar/<doctor>/<date>/day` → { section: 'calendar', detail: '<doctor>/<date>/day' }. Anything else opens the overview. */
function readHash(): { section: SectionId; detail: string | null } {
  const [section, ...rest] = window.location.hash.replace(/^#/, '').split('/');
  const known = SECTIONS.some((s) => s.id === section);
  return { section: known ? (section as SectionId) : 'overview', detail: known && rest.length ? rest.join('/') : null };
}

const link = (section: string, detail?: string) => `#${section}${detail ? `/${detail}` : ''}`;

/** The clinic dashboard at /app: today's overview, doctor calendars, bookings, doctors and settings. */
export default function Dashboard() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState('');
  const [route, setRoute] = useState(readHash);

  useEffect(() => {
    const onHash = () => setRoute(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    api<Me>('GET', '/api/auth/me')
      .then((m) => {
        // A Kartha admin without a clinic of their own works in the admin dashboard.
        if (!m.business && m.user.isAdmin) window.location.replace('/admin');
        else setMe(m);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) window.location.replace('/app/login');
        else setError(e instanceof ApiError ? e.message : 'The dashboard could not be loaded.');
      });
  }, []);

  // The calendar keeps the doctor, day and view in the address, so a reload or a shared link opens the same day.
  const rememberCalendar = useCallback((detail: string) => {
    window.history.replaceState(null, '', `#calendar/${detail}`);
  }, []);

  async function signOut() {
    await api('POST', '/api/auth/logout').catch(() => undefined);
    window.location.assign('/app/login');
  }

  if (error) {
    return (
      <p className="kapp__state" role="alert">
        {error}
      </p>
    );
  }
  if (!me) {
    return (
      <p className="kapp__state" role="status">
        Loading your dashboard…
      </p>
    );
  }
  if (!me.business) {
    return <Onboarding userName={me.user.name} onDone={(business: Business) => setMe({ ...me, business })} onSignOut={signOut} />;
  }

  const business = me.business;
  const header = (
    <div className="kapp__top">
      <div>
        <p className="eyebrow">Clinic dashboard</p>
        <h2 className="kapp__title">{business.name}</h2>
      </div>
      <div className="kapp__account">
        <span className="text-sm muted">{me.user.email}</span>
        {me.user.isAdmin && (
          <a className="btn btn--secondary btn--sm" href="/admin">
            Admin
          </a>
        )}
        <button type="button" className="btn btn--secondary btn--sm" onClick={signOut}>
          Sign out
        </button>
      </div>
    </div>
  );

  if (business.deactivated) {
    return (
      <div className="kapp">
        {header}
        <div className="kpaused card" role="alert">
          <h3 className="h3">Your clinic’s access is paused</h3>
          <p>
            Kartha has paused this clinic’s dashboard, so its calendars and bookings can’t be opened or changed for now, and phone booking is off. Nothing has been deleted:
            when Kartha reactivates the clinic, everything is as you left it.
          </p>
          <p>
            Questions? Write to <a href={`mailto:${site.email}`}>{site.email}</a>.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="kapp">
      {header}
      <nav className="kapp__nav" aria-label="Dashboard sections">
        {SECTIONS.map((s) => (
          <a key={s.id} href={`#${s.id}`} aria-current={route.section === s.id ? 'page' : undefined}>
            {s.label}
          </a>
        ))}
      </nav>

      <section className="kapp__panel" aria-label={SECTIONS.find((s) => s.id === route.section)?.label}>
        {route.section === 'overview' && <OverviewPanel base="/api" timezone={business.timezone} link={link} />}
        {route.section === 'calendar' && <CalendarPanel key={route.detail ?? ''} base="/api" detail={route.detail} onNavigate={rememberCalendar} />}
        {route.section === 'bookings' && <BookingsPanel base="/api" timezone={business.timezone} />}
        {route.section === 'doctors' && <DoctorsPanel base="/api" />}
        {route.section === 'settings' && (
          <div className="ksettings">
            <SettingsPanel business={business} onSaved={(b) => setMe({ ...me, business: b })} />
            <AccountSettings user={me.user} onChange={(user) => setMe({ ...me, user })} />
          </div>
        )}
      </section>
    </div>
  );
}
