import { useId, useState, type SyntheticEvent } from 'react';
import { limits } from '../../../shared/domain';
import { api, ApiError, formatPhone, type Appointment, type Closure, type DoctorWithHours } from '../api';
import { clock, shortDate, slotRange } from './format';
import { Notice } from './ui';

/**
 * Days the clinic is closed, a doctor's leave and blocked times. Bookings already in that time stay
 * booked: the server lists them and the clinic must say it will tell those patients before it closes.
 */
export default function ClosuresPanel({
  base,
  timezone,
  today,
  doctors,
  closures,
  onChanged,
}: {
  base: string;
  timezone: string;
  today: string;
  doctors: DoctorWithHours[];
  closures: Closure[];
  onChanged: () => void;
}) {
  const id = useId();
  const blank = { doctorId: '', date: today, wholeDay: true, start: '10:00', end: '11:00', reason: '' };
  const [form, setForm] = useState(blank);
  const [affected, setAffected] = useState<Appointment[] | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [busy, setBusy] = useState(false);

  async function add(acknowledgeBookings: boolean) {
    setBusy(true);
    setErrors({});
    setMessage(null);
    try {
      const res = await api<{ bookingsKept: number }>('POST', `${base}/closures`, {
        doctorId: form.doctorId || null,
        date: form.date,
        start: form.wholeDay ? null : form.start,
        end: form.wholeDay ? null : form.end,
        reason: form.reason,
        acknowledgeBookings,
      });
      setAffected(null);
      setForm(blank);
      setMessage({ text: res.bookingsKept ? `Saved. ${res.bookingsKept} booking(s) in that time stay booked: remember to tell those patients.` : 'Saved.', tone: 'info' });
      onChanged();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'closure_has_bookings') setAffected((e.details.bookings as Appointment[]) ?? []);
      if (e instanceof ApiError) setErrors(e.fields);
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not save.', tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function remove(closure: Closure) {
    setMessage(null);
    try {
      await api('DELETE', `${base}/closures/${closure.id}`);
      setMessage({ text: 'Removed. Those slots can be booked again.', tone: 'info' });
      onChanged();
    } catch (e) {
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not remove it.', tone: 'error' });
    }
  }

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    void add(false);
  };

  return (
    <section className="card kclosures" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="h3">
        Holidays, leave and blocked times
      </h3>
      <p className="text-sm muted">The calendar and the phone menu don’t offer these times. Bookings already made in them are kept.</p>
      {closures.length > 0 ? (
        <ul className="kclosures__list">
          {closures.map((c) => (
            <li key={c.id}>
              <span>
                <strong>{shortDate(c.date)}</strong> · {c.start && c.end ? `${clock(c.start)}–${clock(c.end)}` : 'Whole day'} · {c.doctorName ?? 'Whole clinic'}
                {c.reason ? ` · ${c.reason}` : ''}
              </span>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => remove(c)}>
                Remove<span className="visually-hidden"> {shortDate(c.date)} {c.doctorName ?? 'whole clinic'}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm muted">Nothing planned.</p>
      )}
      <form className="kform kclosures__form" onSubmit={submit} noValidate>
        <div className="kfield">
          <label htmlFor={`${id}-who`}>For</label>
          <select id={`${id}-who`} value={form.doctorId} onChange={(e) => setForm({ ...form, doctorId: e.target.value })}>
            <option value="">The whole clinic (holiday)</option>
            {doctors.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} (leave or blocked time)
              </option>
            ))}
          </select>
        </div>
        <div className="kfield">
          <label htmlFor={`${id}-date`}>Date</label>
          <input id={`${id}-date`} type="date" min={today} value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} aria-invalid={errors.date ? true : undefined} />
          {errors.date && <p className="kfield__error">{errors.date}</p>}
        </div>
        <label className="kcheck">
          <input type="checkbox" checked={form.wholeDay} onChange={(e) => setForm({ ...form, wholeDay: e.target.checked })} /> Whole day
        </label>
        {!form.wholeDay && (
          <div className="khours__session">
            <div className="kfield">
              <label htmlFor={`${id}-start`}>From</label>
              <input id={`${id}-start`} type="time" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} />
            </div>
            <div className="kfield">
              <label htmlFor={`${id}-end`}>To</label>
              <input id={`${id}-end`} type="time" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} aria-invalid={errors.end ? true : undefined} />
              {errors.end && <p className="kfield__error">{errors.end}</p>}
            </div>
          </div>
        )}
        <div className="kfield">
          <label htmlFor={`${id}-reason`}>Reason (optional)</label>
          <input id={`${id}-reason`} maxLength={limits.closureReasonChars} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
        </div>
        {affected && (
          <div className="kconflicts">
            <h4 className="kdialog__subtitle">Bookings already in this time</h4>
            <ul>
              {affected.map((a) => (
                <li key={a.id}>
                  {shortDate(a.date)}, token {a.token} ({slotRange(a.startsAt, a.endsAt, timezone)}) · {a.patientName ?? 'No name'}
                  {a.phone ? ` · ${formatPhone(a.phone)}` : ' · no phone number'}
                </li>
              ))}
            </ul>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => add(true)}>
              Keep these bookings and close the time
            </button>
          </div>
        )}
        <Notice message={message?.text ?? ''} tone={message?.tone} />
        <div className="kform__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            Add
          </button>
        </div>
      </form>
    </section>
  );
}
