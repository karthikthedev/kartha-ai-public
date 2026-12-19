import { useCallback, useEffect, useId, useState } from 'react';
import { addDays, isDate } from '../../../shared/dates';
import { bookingChannelLabels } from '../../../shared/domain';
import { api, ApiError, formatPhone, type AppointmentWithDoctor, type DoctorWithHours } from '../api';
import BookingDialog, { type DialogTarget } from './BookingDialog';
import { shortDate, slotRange } from './format';
import { AppointmentChip, Notice, useAutoRefresh } from './ui';

type Show = 'live' | 'cancelled' | 'all';

/** Every booking in a date range, for all doctors or one, including cancelled ones when asked. */
export default function BookingsPanel({ base, timezone }: { base: string; timezone: string }) {
  const id = useId();
  const [doctors, setDoctors] = useState<DoctorWithHours[]>([]);
  const [filters, setFilters] = useState<{ from: string; to: string; doctorId: string; show: Show } | null>(null);
  const [appointments, setAppointments] = useState<AppointmentWithDoctor[] | null>(null);
  const [error, setError] = useState('');
  const [target, setTarget] = useState<DialogTarget | null>(null);

  useEffect(() => {
    api<{ today: string; doctors: DoctorWithHours[] }>('GET', `${base}/doctors`)
      .then((r) => {
        setDoctors(r.doctors);
        setFilters({ from: r.today, to: addDays(r.today, 13), doctorId: '', show: 'live' });
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the bookings.'));
  }, [base]);

  const load = useCallback(() => {
    if (!filters) return;
    const query = new URLSearchParams({ from: filters.from, to: filters.to, show: filters.show });
    if (filters.doctorId) query.set('doctorId', filters.doctorId);
    api<{ appointments: AppointmentWithDoctor[] }>('GET', `${base}/appointments?${query}`)
      .then((r) => {
        setAppointments(r.appointments);
        setError('');
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the bookings.'));
  }, [base, filters]);
  useAutoRefresh(load, 30);

  if (!filters) return error ? <Notice message={error} tone="error" /> : <p role="status">Loading bookings…</p>;
  const set = (changes: Partial<typeof filters>) => setFilters({ ...filters, ...changes });

  return (
    <div className="kbookings">
      <div className="kfilters">
        <div className="kfield">
          <label htmlFor={`${id}-from`}>From</label>
          <input id={`${id}-from`} type="date" value={filters.from} onChange={(e) => isDate(e.target.value) && set({ from: e.target.value, to: e.target.value > filters.to ? e.target.value : filters.to })} />
        </div>
        <div className="kfield">
          <label htmlFor={`${id}-to`}>To</label>
          <input id={`${id}-to`} type="date" value={filters.to} min={filters.from} onChange={(e) => isDate(e.target.value) && e.target.value >= filters.from && set({ to: e.target.value })} />
        </div>
        <div className="kfield">
          <label htmlFor={`${id}-doctor`}>Doctor</label>
          <select id={`${id}-doctor`} value={filters.doctorId} onChange={(e) => set({ doctorId: e.target.value })}>
            <option value="">All doctors</option>
            {doctors.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </div>
        <div className="kfield">
          <label htmlFor={`${id}-show`}>Show</label>
          <select id={`${id}-show`} value={filters.show} onChange={(e) => set({ show: e.target.value as Show })}>
            <option value="live">Booked and pre-booked</option>
            <option value="cancelled">Cancelled</option>
            <option value="all">All</option>
          </select>
        </div>
      </div>
      <Notice message={error} tone="error" />
      {appointments === null && !error && <p role="status">Loading bookings…</p>}
      {appointments?.length === 0 && <p className="kempty">No bookings in these dates.</p>}
      {appointments && appointments.length > 0 && (
        <ul className="kbookrows">
          {appointments.map((a) => (
            <li key={a.id}>
              <button type="button" className="kbookrow" onClick={() => setTarget({ kind: 'appointment', appointmentId: a.id })}>
                <span className="kbookrow__when">
                  {shortDate(a.date)}, {slotRange(a.startsAt, a.endsAt, timezone)}
                </span>
                <span className="kbookrow__token">Token {a.token}</span>
                <span className="kbookrow__doctor">{a.doctorName}</span>
                <span className="kbookrow__who">
                  {a.patientName ?? 'No name'} · {a.phone ? formatPhone(a.phone) : <span className="muted">no phone number</span>}
                  <span className="muted"> · {bookingChannelLabels[a.channel]}</span>
                </span>
                <AppointmentChip status={a.status} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <BookingDialog base={base} timezone={timezone} target={target} onClose={() => setTarget(null)} onChanged={load} />
    </div>
  );
}
