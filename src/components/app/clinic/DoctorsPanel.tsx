import { useCallback, useEffect, useId, useState, type SyntheticEvent } from 'react';
import { limits } from '../../../shared/domain';
import { api, ApiError, type Appointment, type Closure, type DoctorWithHours } from '../api';
import ClosuresPanel from './ClosuresPanel';
import { hoursSummary } from './format';
import HoursEditor from './HoursEditor';
import { Modal, Notice } from './ui';

type DoctorsData = { today: string; timezone: string; doctors: DoctorWithHours[]; closures: Closure[] };

/**
 * The clinic's doctors: add them, change their details and phone key, set their weekly hours, switch
 * them off (their bookings stay), and plan holidays, leave and blocked times.
 */
export default function DoctorsPanel({ base }: { base: string }) {
  const [data, setData] = useState<DoctorsData | null>(null);
  const [error, setError] = useState('');
  // A failure shows as an error (red, announced at once), never in the style of a success.
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [editing, setEditing] = useState<DoctorWithHours | 'new' | null>(null);
  const [hoursFor, setHoursFor] = useState<DoctorWithHours | null>(null);
  const [switchingOff, setSwitchingOff] = useState<{ doctor: DoctorWithHours; bookings: Appointment[] } | null>(null);

  const load = useCallback(() => {
    api<DoctorsData>('GET', `${base}/doctors`)
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the doctors.'));
  }, [base]);
  useEffect(load, [load]);

  async function setActive(doctor: DoctorWithHours, active: boolean, acknowledgeBookings = false) {
    setMessage(null);
    try {
      await api('PATCH', `${base}/doctors/${doctor.id}`, { active, acknowledgeBookings });
      setSwitchingOff(null);
      setMessage({
        text: active ? `${doctor.name} takes bookings again.` : `${doctor.name} is switched off: no new bookings. Their existing bookings stay.`,
        tone: 'info',
      });
      load();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'doctor_has_bookings') setSwitchingOff({ doctor, bookings: (e.details.bookings as Appointment[]) ?? [] });
      else {
        // Close the confirmation, if it is open, so the error isn't hidden behind it.
        setSwitchingOff(null);
        setMessage({ text: e instanceof ApiError ? e.message : 'Could not change the doctor.', tone: 'error' });
      }
    }
  }

  if (!data) return error ? <Notice message={error} tone="error" /> : <p role="status">Loading doctors…</p>;

  return (
    <div className="kdoctors">
      <div className="kpanel__head">
        <h3 className="h3">Doctors</h3>
        <button type="button" className="btn btn--primary btn--sm" onClick={() => setEditing('new')}>
          Add a doctor
        </button>
      </div>
      <Notice message={message?.text ?? ''} tone={message?.tone} />
      {data.doctors.length === 0 && <p className="kempty">No doctors yet. Add each doctor who sees patients, then set their working hours.</p>}
      <ul className="kdoctor-list">
        {data.doctors.map((d) => (
          <li key={d.id} className={`card kdoctor${d.active ? '' : ' is-off'}`}>
            <div className="kdoctor__head">
              <div>
                <h4 className="kdoctor__name">{d.name}</h4>
                <p className="text-sm muted">
                  {d.specialty ? `${d.specialty} · ` : ''}Phone key {d.menuKey} · {d.slotMinutes}-minute slots
                </p>
              </div>
              <span className={`kbadge${d.active ? ' kbadge--ok' : ''}`}>{d.active ? 'Taking bookings' : 'Switched off'}</span>
            </div>
            <p className="kdoctor__hours">{hoursSummary(d.hours)}</p>
            <p className="text-sm muted">{d.upcomingBookings ? `${d.upcomingBookings} upcoming booking(s)` : 'No upcoming bookings'}</p>
            <div className="kform__actions">
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setHoursFor(d)}>
                Working hours<span className="visually-hidden"> for {d.name}</span>
              </button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setEditing(d)}>
                Edit details<span className="visually-hidden"> of {d.name}</span>
              </button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setActive(d, !d.active)}>
                {d.active ? 'Switch off' : 'Switch on'}
                <span className="visually-hidden"> {d.name}</span>
              </button>
            </div>
          </li>
        ))}
      </ul>

      <ClosuresPanel base={base} timezone={data.timezone} today={data.today} doctors={data.doctors.filter((d) => d.active)} closures={data.closures} onChanged={load} />

      {editing && (
        <DoctorForm
          base={base}
          doctor={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(text) => {
            setEditing(null);
            setMessage({ text, tone: 'info' });
            load();
          }}
        />
      )}
      {hoursFor && <HoursEditor base={base} timezone={data.timezone} doctor={hoursFor} onClose={() => setHoursFor(null)} onSaved={load} />}
      {switchingOff && (
        <Modal open title={`Switch off ${switchingOff.doctor.name}?`} onClose={() => setSwitchingOff(null)}>
          <p>
            {switchingOff.doctor.name} has {switchingOff.bookings.length} upcoming booking(s). Switching off stops new bookings (callers won’t hear this doctor), but these
            bookings stay booked. Tell those patients, or cancel the bookings first.
          </p>
          <div className="kform__actions">
            <button type="button" className="btn btn--primary" onClick={() => setActive(switchingOff.doctor, false, true)}>
              Switch off and keep the bookings
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => setSwitchingOff(null)}>
              Go Back
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function DoctorForm({ base, doctor, onClose, onSaved }: { base: string; doctor: DoctorWithHours | null; onClose: () => void; onSaved: (message: string) => void }) {
  const id = useId();
  const [form, setForm] = useState({ name: doctor?.name ?? '', specialty: doctor?.specialty ?? '', menuKey: doctor ? String(doctor.menuKey) : '', slotMinutes: String(doctor?.slotMinutes ?? 15) });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    setMessage('');
    try {
      const body = { name: form.name, specialty: form.specialty, menuKey: form.menuKey ? Number(form.menuKey) : null, ...(doctor ? {} : { slotMinutes: Number(form.slotMinutes) }) };
      if (doctor) await api('PATCH', `${base}/doctors/${doctor.id}`, { ...body, menuKey: body.menuKey ?? undefined });
      else await api('POST', `${base}/doctors`, body);
      onSaved(doctor ? 'Doctor saved.' : `${form.name} added. Now set their working hours.`);
    } catch (e) {
      if (e instanceof ApiError) {
        setErrors(e.fields);
        setMessage(e.message);
      } else setMessage('Could not save.');
      setBusy(false);
    }
  }

  return (
    <Modal open title={doctor ? `Edit ${doctor.name}` : 'Add a doctor'} onClose={onClose}>
      <form className="kform" onSubmit={submit} noValidate>
        <div className="kfield">
          <label htmlFor={`${id}-name`}>Name, as callers hear it</label>
          <input id={`${id}-name`} value={form.name} maxLength={limits.doctorNameChars} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-invalid={errors.name ? true : undefined} />
          <p className={errors.name ? 'kfield__error' : 'kfield__hint'}>{errors.name ?? 'For example “Dr. Ramesh Kumar”.'}</p>
        </div>
        <div className="kfield">
          <label htmlFor={`${id}-specialty`}>Speciality (optional)</label>
          <input id={`${id}-specialty`} value={form.specialty} maxLength={limits.doctorSpecialtyChars} onChange={(e) => setForm({ ...form, specialty: e.target.value })} />
        </div>
        <div className="kfield">
          <label htmlFor={`${id}-key`}>Phone menu key</label>
          <select id={`${id}-key`} value={form.menuKey} onChange={(e) => setForm({ ...form, menuKey: e.target.value })} aria-invalid={errors.menuKey ? true : undefined}>
            {!doctor && <option value="">Next free key</option>}
            {[1, 2, 3, 4, 5, 6, 7, 8].map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <p className={errors.menuKey ? 'kfield__error' : 'kfield__hint'}>{errors.menuKey ?? 'Callers press this key to choose the doctor. 9 is always the reception.'}</p>
        </div>
        {!doctor && (
          <div className="kfield">
            <label htmlFor={`${id}-slot`}>Slot length</label>
            <select id={`${id}-slot`} value={form.slotMinutes} onChange={(e) => setForm({ ...form, slotMinutes: e.target.value })}>
              {[5, 10, 15, 20, 25, 30, 40, 45, 60, 90, 120].map((m) => (
                <option key={m} value={m}>
                  {m} minutes
                </option>
              ))}
            </select>
          </div>
        )}
        <Notice message={message} tone="error" />
        <div className="kform__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {doctor ? 'Save' : 'Add doctor'}
          </button>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
