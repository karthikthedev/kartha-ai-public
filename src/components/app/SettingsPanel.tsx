import { useId, useState, type SyntheticEvent } from 'react';
import { api, ApiError, formatPhone, type Business } from './api';

const TIME_ZONES = ['Asia/Kolkata', 'Asia/Dubai', 'Asia/Singapore', 'Europe/London', 'America/New_York'];

/** The clinic's own details, and (read only) how its phone booking is set up by Kartha. */
export default function SettingsPanel({ business, onSaved }: { business: Business; onSaved: (b: Business) => void }) {
  const [form, setForm] = useState({
    name: business.name,
    city: business.city ?? '',
    timezone: business.timezone,
    contactPhone: business.contactPhone ?? '',
    contactEmail: business.contactEmail ?? '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const id = useId();

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    setErrors({});
    try {
      const { business: updated } = await api<{ business: Business }>('PATCH', '/api/business', form);
      onSaved(updated);
      setMessage('Settings saved.');
    } catch (e) {
      if (e instanceof ApiError) {
        setErrors(e.fields);
        setMessage(e.message);
      } else setMessage('Could not save. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  const field = (name: keyof typeof form, label: string, extra: { max?: number; type?: string; hint?: string } = {}) => (
    <div className="kfield">
      <label htmlFor={`${id}-${name}`}>{label}</label>
      <input
        id={`${id}-${name}`}
        type={extra.type ?? 'text'}
        maxLength={extra.max}
        value={form[name]}
        onChange={(e) => setForm({ ...form, [name]: e.target.value })}
        aria-invalid={errors[name] ? true : undefined}
        aria-describedby={errors[name] || extra.hint ? `${id}-${name}-note` : undefined}
      />
      {(errors[name] || extra.hint) && (
        <p id={`${id}-${name}-note`} className={errors[name] ? 'kfield__error' : 'kfield__hint'}>
          {errors[name] ?? extra.hint}
        </p>
      )}
    </div>
  );

  const booking = business.booking;
  return (
    <div className="ksettings">
      <form className="kform card" onSubmit={submit} noValidate>
        <h3 className="h3">Clinic details</h3>
        {field('name', 'Clinic name', { max: 120 })}
        {field('city', 'City', { max: 80 })}
        {field('contactPhone', 'Clinic phone number (optional)', { type: 'tel', max: 30, hint: 'So Kartha can reach the clinic. It isn’t given to patients.' })}
        {field('contactEmail', 'Clinic email (optional)', { type: 'email', max: 254 })}
        <div className="kfield">
          <label htmlFor={`${id}-timezone`}>Time zone</label>
          <select id={`${id}-timezone`} value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} aria-describedby={`${id}-timezone-hint`}>
            {[...new Set([form.timezone, ...TIME_ZONES])].map((tz) => (
              <option key={tz} value={tz}>
                {tz === 'Asia/Kolkata' ? 'India (Asia/Kolkata)' : tz}
              </option>
            ))}
          </select>
          <p id={`${id}-timezone-hint`} className={errors.timezone ? 'kfield__error' : 'kfield__hint'}>
            {errors.timezone ?? 'All dates and times in the calendar use it. It can’t change while there are upcoming bookings.'}
          </p>
        </div>
        {message && (
          <p className="kform__message" role="status">
            {message}
          </p>
        )}
        <div className="kform__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            Save settings
          </button>
        </div>
      </form>

      <section className="card ksettings__booking" aria-labelledby={`${id}-booking`}>
        <h3 id={`${id}-booking`} className="h3">
          Phone booking
        </h3>
        <p className="muted">
          {booking.enabled
            ? 'Patients who call your Kartha number can choose a doctor and book a token on the keypad.'
            : 'Phone booking is not switched on for your clinic yet.'}{' '}
          Kartha sets these up for you; write to us to change them.
        </p>
        <dl className="kbooking">
          <div>
            <dt>Your Kartha number</dt>
            <dd>{booking.exophone ? formatPhone(booking.exophone) : 'Not set yet'}</dd>
          </div>
          <div>
            <dt>Reception (callers press 9)</dt>
            <dd>{booking.receptionPhone ? formatPhone(booking.receptionPhone) : 'Not set yet'}</dd>
          </div>
          <div>
            <dt>Callers can book</dt>
            <dd>{booking.days === 1 ? 'Today only' : `Today and the next ${booking.days - 1} day${booking.days === 2 ? '' : 's'}`}</dd>
          </div>
          <div>
            <dt>Bookings per number per day</dt>
            <dd>{booking.maxBookingsPerPhonePerDay}</dd>
          </div>
          <div>
            <dt>Confirmation SMS</dt>
            <dd>{business.confirmationSms ? 'On: callers who book a token from a mobile get one SMS after the call' : 'Off: callers hear their token on the call, with no SMS'}</dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
