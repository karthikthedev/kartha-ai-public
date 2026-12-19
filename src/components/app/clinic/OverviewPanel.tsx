import { useCallback, useState } from 'react';
import { dayStatusLabels } from '../../../shared/domain';
import { api, ApiError, formatPhone, type AppointmentWithDoctor, type Overview } from '../api';
import BookingDialog, { type DialogTarget } from './BookingDialog';
import { clock, longDate, relativeDay, shortDate, slotRange } from './format';
import { AppointmentChip, Notice, useAutoRefresh } from './ui';

/**
 * The first screen: whether phone bookings get a confirmation SMS, today's slots for each doctor, the
 * next bookings, and the pre-bookings that are still waiting to be confirmed or cancelled. `link` builds
 * the address of another section (`#calendar/<doctor>/<date>/day` for the clinic, inside the clinic's
 * page for an admin).
 */
export default function OverviewPanel({ base, timezone, link }: { base: string; timezone: string; link: (section: string, detail?: string) => string }) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [target, setTarget] = useState<DialogTarget | null>(null);

  const load = useCallback(() => {
    api<Overview>('GET', `${base}/overview`)
      .then((o) => {
        setOverview(o);
        setError('');
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load today’s overview.'));
  }, [base]);
  useAutoRefresh(load, 30);

  if (!overview) return error ? <Notice message={error} tone="error" /> : <p role="status">Loading today…</p>;
  const today = overview.today;

  const bookingRow = (a: AppointmentWithDoctor) => (
    <li key={a.id}>
      <button type="button" className="kbookrow" onClick={() => setTarget({ kind: 'appointment', appointmentId: a.id })}>
        <span className="kbookrow__when">
          {relativeDay(a.date, today) ?? shortDate(a.date)}, {slotRange(a.startsAt, a.endsAt, timezone)}
        </span>
        <span className="kbookrow__token">Token {a.token}</span>
        <span className="kbookrow__doctor">{a.doctorName}</span>
        <span className="kbookrow__who">
          {a.patientName ?? 'No name'} · {a.phone ? formatPhone(a.phone) : <span className="muted">no phone number</span>}
        </span>
        <AppointmentChip status={a.status} />
      </button>
    </li>
  );

  return (
    <div className="koverview">
      <p className="koverview__date">
        Today, <strong>{longDate(today)}</strong>
      </p>
      <p className="text-sm muted">
        {overview.confirmationSms
          ? 'Confirmation SMS: on. Kartha texts the token in English to callers who book from a mobile number, when the clinic and doctor names are in English letters.'
          : 'Confirmation SMS: off. Callers who book by phone hear their token on the call; Kartha doesn’t send them an SMS.'}
      </p>
      <Notice message={error} tone="error" />

      {!overview.hasDoctors && (
        <div className="kempty">
          <p>
            Start by adding your doctors and their working hours. <a href={link('doctors')}>Add a doctor</a>
          </p>
        </div>
      )}

      {overview.doctors.length > 0 && (
        <section aria-labelledby="overview-today">
          <h3 id="overview-today" className="h3 koverview__title">
            Today’s slots
          </h3>
          <ul className="kdoctorday">
            {overview.doctors.map(({ doctor, today: day }) => (
              <li key={doctor.id} className="card kdoctorday__card">
                <div className="kdoctorday__head">
                  <strong>{doctor.name}</strong>
                  {doctor.specialty && <span className="muted text-sm">{doctor.specialty}</span>}
                </div>
                {day.status === 'open' ? (
                  <>
                    <p className="text-sm muted">{day.hours.map((h) => `${clock(h.start)}–${clock(h.end)}`).join(', ')}</p>
                    <dl className="kstats">
                      <div className="kstats__item kstats__item--booked">
                        <dt>Booked</dt>
                        <dd>{day.counts.booked}</dd>
                      </div>
                      <div className="kstats__item kstats__item--prebooked">
                        <dt>Pre-booked</dt>
                        <dd>{day.counts.prebooked}</dd>
                      </div>
                      <div className="kstats__item kstats__item--available">
                        <dt>Available</dt>
                        <dd>{day.counts.available}</dd>
                      </div>
                      <div className="kstats__item kstats__item--cancelled">
                        <dt>Cancelled</dt>
                        <dd>{day.counts.cancelled}</dd>
                      </div>
                    </dl>
                  </>
                ) : (
                  <p className="kdoctorday__off">
                    {dayStatusLabels[day.status]}
                    {day.closure?.reason ? `: ${day.closure.reason}` : ''}
                    {day.counts.booked + day.counts.prebooked > 0 ? ` · ${day.counts.booked + day.counts.prebooked} booking(s) kept` : ''}
                  </p>
                )}
                <a className="btn btn--secondary btn--sm" href={link('calendar', `${doctor.id}/${today}/day`)}>
                  Open today’s calendar
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      {overview.prebooked.length > 0 && (
        <section aria-labelledby="overview-prebooked">
          <h3 id="overview-prebooked" className="h3 koverview__title">
            Pre-bookings to confirm
          </h3>
          <p className="text-sm muted">These slots are held for patients. Confirm or cancel each one; they don’t expire on their own.</p>
          <ul className="kbookrows">{overview.prebooked.map(bookingRow)}</ul>
        </section>
      )}

      <section aria-labelledby="overview-upcoming">
        <h3 id="overview-upcoming" className="h3 koverview__title">
          Upcoming bookings
        </h3>
        {overview.upcoming.length ? <ul className="kbookrows">{overview.upcoming.map(bookingRow)}</ul> : <p className="kempty">No upcoming bookings.</p>}
      </section>

      <BookingDialog base={base} timezone={timezone} target={target} onClose={() => setTarget(null)} onChanged={load} />
    </div>
  );
}
