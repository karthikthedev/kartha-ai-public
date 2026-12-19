import { useId, useState, type SyntheticEvent } from 'react';
import { limits } from '../../shared/domain';
import { api, ApiError, formatDateTime, formatPhone } from '../app/api';
import { Modal, Notice } from '../app/clinic/ui';
import type { AdminClinic, ClinicDetail } from './types';

const TIME_ZONES = ['Asia/Kolkata', 'Asia/Dubai', 'Asia/Singapore', 'Europe/London', 'America/New_York'];

/**
 * A clinic's details, phone booking setup, booking confirmation SMS, access (deactivate and reactivate)
 * and owner accounts, with invitation links for new owners. Every change goes through the admin API, which
 * records who made it.
 */
export default function ClinicSettings({ detail, onChanged }: { detail: ClinicDetail; onChanged: (clinic?: AdminClinic) => void }) {
  const { clinic } = detail;
  return (
    <div className="ksettings ksettings--wide">
      <AccessCard clinic={clinic} onChanged={onChanged} />
      <DetailsForm clinic={clinic} onChanged={onChanged} />
      <BookingForm clinic={clinic} onChanged={onChanged} />
      <BookingSmsCard detail={detail} onChanged={onChanged} />
      <OwnersCard detail={detail} onChanged={onChanged} />
    </div>
  );
}

type Saver = (body: Record<string, unknown>, done: string) => Promise<void>;

function useSaver(clinic: AdminClinic, onChanged: (clinic?: AdminClinic) => void) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [busy, setBusy] = useState(false);
  const save: Saver = async (body, done) => {
    setBusy(true);
    setErrors({});
    setMessage(null);
    try {
      const res = await api<{ clinic: AdminClinic }>('PATCH', `/api/admin/clinics/${clinic.id}`, body);
      setMessage({ text: done, tone: 'info' });
      onChanged(res.clinic);
    } catch (e) {
      if (e instanceof ApiError) setErrors(e.fields);
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not save.', tone: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return { errors, message, busy, save };
}

function Input({ id, label, value, onChange, error, hint, type = 'text', max }: { id: string; label: string; value: string; onChange: (v: string) => void; error?: string; hint?: string; type?: string; max?: number }) {
  return (
    <div className="kfield">
      <label htmlFor={id}>{label}</label>
      <input id={id} type={type} maxLength={max} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={error ? true : undefined} aria-describedby={error || hint ? `${id}-note` : undefined} />
      {(error || hint) && (
        <p id={`${id}-note`} className={error ? 'kfield__error' : 'kfield__hint'}>
          {error ?? hint}
        </p>
      )}
    </div>
  );
}

function DetailsForm({ clinic, onChanged }: { clinic: AdminClinic; onChanged: (clinic?: AdminClinic) => void }) {
  const id = useId();
  const [form, setForm] = useState({ name: clinic.name, city: clinic.city ?? '', timezone: clinic.timezone, contactPhone: clinic.contactPhone ?? '', contactEmail: clinic.contactEmail ?? '' });
  const { errors, message, busy, save } = useSaver(clinic, onChanged);
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    void save(form, 'Clinic details saved.');
  };
  return (
    <form className="kform card" onSubmit={submit} noValidate>
      <h3 className="h3">Clinic details</h3>
      <Input id={`${id}-name`} label="Clinic name" value={form.name} max={120} onChange={(name) => setForm({ ...form, name })} error={errors.name} />
      <Input id={`${id}-city`} label="City" value={form.city} max={80} onChange={(city) => setForm({ ...form, city })} error={errors.city} />
      <Input id={`${id}-phone`} label="Clinic phone number" type="tel" value={form.contactPhone} max={30} onChange={(contactPhone) => setForm({ ...form, contactPhone })} error={errors.contactPhone} />
      <Input id={`${id}-email`} label="Clinic email" type="email" value={form.contactEmail} max={254} onChange={(contactEmail) => setForm({ ...form, contactEmail })} error={errors.contactEmail} />
      <div className="kfield">
        <label htmlFor={`${id}-tz`}>Time zone</label>
        <select id={`${id}-tz`} value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })}>
          {[...new Set([form.timezone, ...TIME_ZONES])].map((tz) => (
            <option key={tz} value={tz}>
              {tz}
            </option>
          ))}
        </select>
        {errors.timezone && <p className="kfield__error">{errors.timezone}</p>}
      </div>
      <Notice message={message?.text ?? ''} tone={message?.tone} />
      <div className="kform__actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          Save details
        </button>
      </div>
    </form>
  );
}

function BookingForm({ clinic, onChanged }: { clinic: AdminClinic; onChanged: (clinic?: AdminClinic) => void }) {
  const id = useId();
  const b = clinic.booking;
  const [form, setForm] = useState({
    bookingEnabled: b.enabled,
    exophone: b.exophone ?? '',
    receptionPhone: b.receptionPhone ?? '',
    bookingDays: String(b.days),
    minNoticeMinutes: String(b.minNoticeMinutes),
    maxBookingsPerPhonePerDay: String(b.maxBookingsPerPhonePerDay),
  });
  const { errors, message, busy, save } = useSaver(clinic, onChanged);
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    void save(
      {
        ...form,
        bookingDays: Number(form.bookingDays),
        minNoticeMinutes: Number(form.minNoticeMinutes),
        maxBookingsPerPhonePerDay: Number(form.maxBookingsPerPhonePerDay),
      },
      'Phone booking settings saved.',
    );
  };
  return (
    <form className="kform card" onSubmit={submit} noValidate>
      <h3 className="h3">Phone booking</h3>
      <p className="text-sm muted">
        Calls to the ExoPhone reach this clinic’s keypad menu; 9 connects the reception number. Both must be set before phone booking can be switched on.
      </p>
      <Input id={`${id}-exophone`} label="ExoPhone (the number callers ring)" type="tel" value={form.exophone} max={30} onChange={(exophone) => setForm({ ...form, exophone })} error={errors.exophone} />
      <Input
        id={`${id}-reception`}
        label="Reception number (press 9)"
        type="tel"
        value={form.receptionPhone}
        max={30}
        onChange={(receptionPhone) => setForm({ ...form, receptionPhone })}
        error={errors.receptionPhone}
        hint="Not the clinic number that forwards to the ExoPhone, or calls would loop."
      />
      <Input id={`${id}-days`} label="Days callers can book (1-14, counting today)" type="number" value={form.bookingDays} onChange={(bookingDays) => setForm({ ...form, bookingDays })} error={errors.bookingDays} />
      <Input id={`${id}-notice`} label="Minimum notice (minutes)" type="number" value={form.minNoticeMinutes} onChange={(minNoticeMinutes) => setForm({ ...form, minNoticeMinutes })} error={errors.minNoticeMinutes} />
      <Input
        id={`${id}-max`}
        label="Bookings per caller's number per day"
        type="number"
        value={form.maxBookingsPerPhonePerDay}
        onChange={(maxBookingsPerPhonePerDay) => setForm({ ...form, maxBookingsPerPhonePerDay })}
        error={errors.maxBookingsPerPhonePerDay}
      />
      <label className="kcheck">
        <input type="checkbox" checked={form.bookingEnabled} onChange={(e) => setForm({ ...form, bookingEnabled: e.target.checked })} /> Phone booking switched on
      </label>
      {errors.bookingEnabled && <p className="kfield__error">{errors.bookingEnabled}</p>}
      <Notice message={message?.text ?? ''} tone={message?.tone} />
      <div className="kform__actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          Save phone booking
        </button>
      </div>
    </form>
  );
}

function AccessCard({ clinic, onChanged }: { clinic: AdminClinic; onChanged: (clinic?: AdminClinic) => void }) {
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [busy, setBusy] = useState(false);
  const active = clinic.deactivatedAt === null;

  async function change() {
    setBusy(true);
    setMessage(null);
    try {
      const res = await api<{ clinic: AdminClinic }>('POST', `/api/admin/clinics/${clinic.id}/${active ? 'deactivate' : 'reactivate'}`, active ? { reason } : {});
      setConfirming(false);
      setReason('');
      setMessage({ text: active ? 'Clinic deactivated. Its users can no longer use the dashboard; its data is kept.' : 'Clinic reactivated. Its users have their access back.', tone: 'info' });
      onChanged(res.clinic);
    } catch (e) {
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not change the access.', tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card kaccess" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="h3">
        Access
      </h3>
      <p>
        <span className={`kbadge${active ? ' kbadge--ok' : ' kbadge--alert'}`}>{active ? 'Active' : 'Deactivated'}</span>{' '}
        {active
          ? 'The clinic’s users can sign in and use their dashboard; phone booking follows its own setting.'
          : `Deactivated ${clinic.deactivatedAt ? formatDateTime(clinic.deactivatedAt) : ''}${clinic.deactivationReason ? ` · ${clinic.deactivationReason}` : ''}. Its users are refused on every request, calls aren’t served and its chat is off. Nothing is deleted.`}
      </p>
      <p className="text-sm muted">This is about the whole clinic’s access. It doesn’t cancel any booking: bookings stay exactly as they are.</p>
      <Notice message={message?.text ?? ''} tone={message?.tone} />
      <div className="kform__actions">
        <button type="button" className={`btn btn--sm ${active ? 'btn--secondary kbtn--danger' : 'btn--primary'}`} onClick={() => setConfirming(true)}>
          {active ? 'Deactivate clinic' : 'Reactivate clinic'}
        </button>
      </div>
      <Modal open={confirming} title={active ? `Deactivate ${clinic.name}?` : `Reactivate ${clinic.name}?`} onClose={() => setConfirming(false)}>
        <p>
          {active
            ? 'Its users will be refused on every dashboard page and request from now on, even if they are signed in. New calls to its number won’t be served, and its chat stops. Doctors, hours, bookings and history are kept.'
            : 'Its users get their dashboard back, and phone booking works again if it is switched on. Everything is as it was.'}
        </p>
        {active && (
          <div className="kfield">
            <label htmlFor={`${id}-reason`}>Reason, for Kartha only (optional)</label>
            <input id={`${id}-reason`} maxLength={limits.deactivationReasonChars} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        )}
        <div className="kform__actions">
          <button type="button" className={`btn ${active ? 'btn--primary kbtn--danger-solid' : 'btn--primary'}`} disabled={busy} onClick={change}>
            {active ? 'Deactivate' : 'Reactivate'}
          </button>
          <button type="button" className="btn btn--secondary" onClick={() => setConfirming(false)}>
            Go Back
          </button>
        </div>
      </Modal>
    </section>
  );
}

/** What Kartha's own booking SMS switch means for this clinic's switch. */
const SMS_SERVICE_TEXT: Record<ClinicDetail['bookingSmsService'], string> = {
  exotel: 'Kartha’s booking SMS is on: clinics switched on here get real SMS through Exotel.',
  mock: 'Kartha’s booking SMS is in local test mode (mock): nothing is sent to anyone.',
  off: 'Kartha’s booking SMS is off for every clinic (BOOKING_SMS_ENABLED), so nothing is sent, whatever this switch says.',
};

/** What switching a clinic on does, for each state of Kartha’s own booking SMS (the confirmation dialog). */
const SWITCH_ON_TEXT: Record<ClinicDetail['bookingSmsService'], string> = {
  exotel:
    'From now on, every caller who books a token with this clinic by phone, from a mobile, gets a real SMS from Kartha after the call. Switch it on only once this clinic’s go-live checks are done.',
  mock: 'Kartha’s booking SMS is in local test mode (mock): this clinic’s phone bookings get a test confirmation that goes to no one. No real SMS is sent.',
  off: 'Nothing is sent yet: Kartha’s booking SMS isn’t on. Once it is, every caller who books a token with this clinic by phone, from a mobile, gets a real SMS from Kartha after the call.',
};

/**
 * The clinic's own booking confirmation SMS switch (off for every clinic until an admin switches it on),
 * next to Kartha's own switch, which it depends on. Both ways ask first: switching on can send real SMS
 * to the clinic's callers, and switching off also stops a confirmation still waiting for its call to end.
 */
function BookingSmsCard({ detail, onChanged }: { detail: ClinicDetail; onChanged: (clinic?: AdminClinic) => void }) {
  const { clinic, bookingSmsService } = detail;
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [busy, setBusy] = useState(false);
  const on = clinic.bookingSmsEnabled;

  async function change() {
    setBusy(true);
    setMessage(null);
    try {
      const res = await api<{ clinic: AdminClinic }>('PUT', `/api/admin/clinics/${clinic.id}/booking-sms`, { enabled: !on });
      setConfirming(false);
      setMessage({ text: on ? 'Booking SMS switched off for this clinic.' : 'Booking SMS switched on for this clinic.', tone: 'info' });
      onChanged(res.clinic);
    } catch (e) {
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not change booking SMS.', tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card ksms" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="h3">
        Booking confirmation SMS
      </h3>
      <p>
        <span className={`kbadge${on ? ' kbadge--ok' : ''}`}>{on ? 'On for this clinic' : 'Off for this clinic'}</span>{' '}
        {on
          ? 'Callers who book a token by phone, from a mobile, get one SMS after the call while Kartha’s booking SMS is on.'
          : 'Callers who book by phone get no SMS. Every clinic starts with it off.'}
      </p>
      <p className="text-sm muted">{SMS_SERVICE_TEXT[bookingSmsService]}</p>
      <Notice message={message?.text ?? ''} tone={message?.tone} />
      <div className="kform__actions">
        <button type="button" className={`btn btn--sm ${on ? 'btn--secondary' : 'btn--primary'}`} onClick={() => setConfirming(true)}>
          {on ? 'Switch SMS off' : 'Switch SMS on'}
        </button>
      </div>
      <Modal open={confirming} title={on ? `Switch booking SMS off for ${clinic.name}?` : `Switch booking SMS on for ${clinic.name}?`} onClose={() => setConfirming(false)}>
        <p>
          {on
            ? 'Its callers get no confirmation SMS from now on, and one still waiting for its call to end isn’t sent. An SMS already sent stays as it is.'
            : SWITCH_ON_TEXT[bookingSmsService]}
        </p>
        <div className="kform__actions">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={change}>
            {on ? 'Switch off' : 'Switch on'}
          </button>
          <button type="button" className="btn btn--secondary" onClick={() => setConfirming(false)}>
            Go Back
          </button>
        </div>
      </Modal>
    </section>
  );
}

function OwnersCard({ detail, onChanged }: { detail: ClinicDetail; onChanged: () => void }) {
  const id = useId();
  const [email, setEmail] = useState(detail.clinic.contactEmail ?? '');
  const [created, setCreated] = useState<{ link: string; email: string; emailRequested: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function invite(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    setMessage(null);
    setCopied(false);
    try {
      const res = await api<{ token: string; invite: { email: string }; emailRequested: boolean }>('POST', `/api/admin/clinics/${detail.clinic.id}/invites`, { email });
      // The link is built here, from this page's own address; the token is shown this once only.
      setCreated({ link: `${window.location.origin}/app/accept-invite#token=${res.token}`, email: res.invite.email, emailRequested: res.emailRequested });
      onChanged();
    } catch (e) {
      if (e instanceof ApiError) setErrors(e.fields);
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not create the invitation.', tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function withdraw(inviteId: string) {
    setMessage(null);
    try {
      await api('POST', `/api/admin/clinics/${detail.clinic.id}/invites/${inviteId}/revoke`, {});
      setMessage({ text: 'Invitation withdrawn: its link no longer works.', tone: 'info' });
      onChanged();
    } catch (e) {
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not withdraw it.', tone: 'error' });
    }
  }

  async function copy() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="card kowners" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="h3">
        Owner accounts
      </h3>
      {detail.owners.length ? (
        <ul className="kowners__list">
          {detail.owners.map((o) => (
            <li key={o.email}>
              <strong>{o.name}</strong> · {o.email} · {o.lastLoginAt ? `last signed in ${formatDateTime(o.lastLoginAt)}` : 'never signed in'}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm muted">No one can sign in to this clinic yet. Invite its owner below.</p>
      )}
      {detail.clinic.contactPhone && <p className="text-sm muted">Clinic phone: {formatPhone(detail.clinic.contactPhone)}</p>}

      <form className="kform" onSubmit={invite} noValidate>
        <h4 className="kdialog__subtitle">Invite an owner</h4>
        <p className="text-sm muted">
          Creates a link that works once, for 7 days. Whoever opens it chooses their own password and can then manage this clinic, so send it only to the owner’s own email
          or phone.
        </p>
        <Input id={`${id}-email`} label="Owner’s email (their login)" type="email" value={email} max={254} onChange={setEmail} error={errors.email} />
        <div className="kform__actions">
          <button type="submit" className="btn btn--primary btn--sm" disabled={busy}>
            Create invitation link
          </button>
        </div>
      </form>
      {created && (
        <div className="kinvite" role="status">
          <p>
            <strong>Invitation for {created.email}.</strong> Copy this link now: it is shown only once.
            {created.emailRequested ? ' We also asked our email provider to send it to them (delivery isn’t confirmed).' : ' Email isn’t set up, so send it yourself.'}
          </p>
          <div className="ksettings__link">
            <code>{created.link}</code>
            <button type="button" className="btn btn--secondary btn--sm" onClick={copy}>
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
        </div>
      )}
      <Notice message={message?.text ?? ''} tone={message?.tone} />
      {detail.invites.length > 0 && (
        <ul className="kowners__list">
          {detail.invites.map((i) => (
            <li key={i.id}>
              {i.email} · <span className="kbadge">{i.status}</span> · created {formatDateTime(i.createdAt)}
              {i.status === 'pending' && (
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => withdraw(i.id)}>
                  Withdraw<span className="visually-hidden"> the invitation for {i.email}</span>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
