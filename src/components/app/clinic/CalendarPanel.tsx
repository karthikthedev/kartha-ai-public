import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { addDays, addMonths, isDate, monthStart, weekStart } from '../../../shared/dates';
import { dayStatusLabels, SLOT_STATUSES, unavailableReasonLabels, WEEKDAY_NAMES } from '../../../shared/domain';
import { api, ApiError, formatPhone, type CalendarDay, type CalendarDaySummary, type CalendarSlot, type DoctorWithHours } from '../api';
import BookingDialog, { type DialogTarget } from './BookingDialog';
import { clock, longDate, monthTitle, relativeDay, shortDate, slotRange, timeLabel } from './format';
import { Notice, StatusChip, useAutoRefresh } from './ui';

type View = 'month' | 'week' | 'day';
const VIEWS: { id: View; label: string }[] = [
  { id: 'month', label: 'Month' },
  { id: 'week', label: 'Week' },
  { id: 'day', label: 'Day' },
];

/** "<doctorId>/<date>/<view>" from the address, for links into a doctor's day. */
function parseDetail(detail: string | null): { doctorId: string | null; date: string | null; view: View | null } {
  const [doctorId, date, view] = (detail ?? '').split('/');
  return {
    doctorId: doctorId || null,
    date: date && isDate(date) ? date : null,
    view: view === 'month' || view === 'week' || view === 'day' ? view : null,
  };
}

/**
 * A doctor's calendar: pick the doctor, then a month, week or day. Every slot's status comes from the
 * server; the page only draws it, refreshes it every 30 seconds and after each change, and opens the
 * booking dialog for the slot that was clicked.
 */
export default function CalendarPanel({ base, detail, onNavigate }: { base: string; detail: string | null; onNavigate?: (detail: string) => void }) {
  const id = useId();
  const initial = useMemo(() => parseDetail(detail), [detail]);
  const [doctors, setDoctors] = useState<DoctorWithHours[] | null>(null);
  const [today, setToday] = useState<string | null>(null);
  const [doctorId, setDoctorId] = useState<string | null>(initial.doctorId);
  const [view, setView] = useState<View>(initial.view ?? 'day');
  const [date, setDate] = useState<string | null>(initial.date);
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [summary, setSummary] = useState<CalendarDaySummary[] | null>(null);
  const [days, setDays] = useState<CalendarDay[] | null>(null);
  const [error, setError] = useState('');
  const [target, setTarget] = useState<DialogTarget | null>(null);

  useEffect(() => {
    api<{ today: string; timezone: string; doctors: DoctorWithHours[] }>('GET', `${base}/doctors`)
      .then((r) => {
        setDoctors(r.doctors);
        setToday(r.today);
        setTimezone(r.timezone);
        setDate((d) => d ?? r.today);
        setDoctorId((current) => (current && r.doctors.some((d) => d.id === current) ? current : (r.doctors.find((d) => d.active) ?? r.doctors[0])?.id ?? null));
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the doctors.'));
  }, [base]);

  useEffect(() => {
    if (doctorId && date) onNavigate?.(`${doctorId}/${date}/${view}`);
  }, [doctorId, date, view, onNavigate]);

  const range = useMemo(() => {
    if (!date) return null;
    if (view === 'month') {
      const from = weekStart(monthStart(date));
      return { from, to: addDays(from, 41) };
    }
    if (view === 'week') {
      const from = weekStart(date);
      return { from, to: addDays(from, 6) };
    }
    return { from: date, to: date };
  }, [date, view]);

  const load = useCallback(() => {
    if (!doctorId || !range) return;
    const path = `${base}/doctors/${doctorId}/${view === 'month' ? 'calendar' : 'slots'}?from=${range.from}&to=${range.to}`;
    api<{ today: string; timezone: string; days: CalendarDay[] | CalendarDaySummary[] }>('GET', path)
      .then((r) => {
        setToday(r.today);
        setTimezone(r.timezone);
        if (view === 'month') setSummary(r.days as CalendarDaySummary[]);
        else setDays(r.days as CalendarDay[]);
        setError('');
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the calendar.'));
  }, [base, doctorId, view, range]);
  useAutoRefresh(load, 30);

  if (error && !doctors) return <Notice message={error} tone="error" />;
  if (!doctors || !date || !today) return <p role="status">Loading the calendar…</p>;
  if (!doctors.length) {
    return <p className="kempty">There are no doctors yet. Add one under Doctors, with their working hours, and their calendar appears here.</p>;
  }
  const doctor = doctors.find((d) => d.id === doctorId) ?? doctors[0];

  const step = (direction: 1 | -1) => setDate(view === 'month' ? addMonths(date, direction) : addDays(date, direction * (view === 'week' ? 7 : 1)));
  const openDay = (day: string) => {
    setDate(day);
    setView('day');
  };
  const openSlot = (day: string, slot: CalendarSlot) => setTarget({ kind: 'slot', doctorId: doctor.id, doctorName: doctor.name, date: day, slot });
  const heading = view === 'month' ? monthTitle(date) : view === 'week' ? `Week of ${shortDate(weekStart(date))}` : longDate(date);

  return (
    <div className="kcal">
      <div className="kcal__toolbar">
        <div className="kfield kcal__doctor">
          <label htmlFor={`${id}-doctor`}>Doctor</label>
          <select id={`${id}-doctor`} value={doctor.id} onChange={(e) => setDoctorId(e.target.value)}>
            {doctors.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
                {d.specialty ? ` (${d.specialty})` : ''}
                {d.active ? '' : ' (switched off)'}
              </option>
            ))}
          </select>
        </div>
        <div className="kseg" role="group" aria-label="Calendar view">
          {VIEWS.map((v) => (
            <button key={v.id} type="button" aria-pressed={view === v.id} onClick={() => setView(v.id)}>
              {v.label}
            </button>
          ))}
        </div>
      </div>

      <div className="kcal__nav">
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => step(-1)} aria-label={`Previous ${view}`}>
          ‹ Previous
        </button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => setDate(today)} disabled={date === today && view === 'day'}>
          Today
        </button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => step(1)} aria-label={`Next ${view}`}>
          Next ›
        </button>
        <div className="kfield kfield--inline kcal__pick">
          <label htmlFor={`${id}-date`}>Go to date</label>
          <input id={`${id}-date`} type="date" value={date} onChange={(e) => isDate(e.target.value) && setDate(e.target.value)} />
        </div>
      </div>

      <h3 className="kcal__heading" aria-live="polite">
        {heading}
        {view === 'day' && relativeDay(date, today) && <span className="kcal__relative"> · {relativeDay(date, today)}</span>}
      </h3>
      <Legend />
      <Notice message={error} tone="error" />

      {view === 'month' && <MonthView date={date} today={today} days={summary} onOpen={openDay} />}
      {view === 'week' && <WeekView today={today} timezone={timezone} days={days} onOpenDay={openDay} onOpenSlot={openSlot} />}
      {view === 'day' && <DayView today={today} timezone={timezone} day={days?.find((d) => d.date === date) ?? null} onOpenSlot={openSlot} onOpenBooking={(appointmentId) => setTarget({ kind: 'appointment', appointmentId })} />}

      <BookingDialog base={base} timezone={timezone} target={target} onClose={() => setTarget(null)} onChanged={load} />
    </div>
  );
}

function Legend() {
  return (
    <ul className="klegend" aria-label="What the colours mean">
      {SLOT_STATUSES.map((s) => (
        <li key={s}>
          <StatusChip status={s} />
        </li>
      ))}
    </ul>
  );
}

const dayNote = (day: CalendarDaySummary | CalendarDay) => {
  if (day.status === 'open') return null;
  const reason = day.closure?.reason ? `: ${day.closure.reason}` : '';
  return `${dayStatusLabels[day.status]}${reason}`;
};

function MonthView({ date, today, days, onOpen }: { date: string; today: string; days: CalendarDaySummary[] | null; onOpen: (date: string) => void }) {
  if (!days) return <p role="status">Loading the month…</p>;
  const month = date.slice(0, 7);
  return (
    <div className="kmonth">
      <div className="kmonth__weekdays" aria-hidden="true">
        {[1, 2, 3, 4, 5, 6, 0].map((d) => (
          <span key={d}>{WEEKDAY_NAMES[d].slice(0, 3)}</span>
        ))}
      </div>
      <ol className="kmonth__days" aria-label={`${monthTitle(date)}: choose a day to see its slots`}>
        {days.map((day) => {
          const note = dayNote(day);
          const booked = day.counts.booked + day.counts.prebooked;
          const label = `${longDate(day.date)}${day.date === today ? ', today' : ''}. ${note ?? `${day.counts.available} available, ${day.counts.booked} booked, ${day.counts.prebooked} pre-booked`}`;
          return (
            <li key={day.date}>
              <button
                type="button"
                className={`kmonth__day kmonth__day--${day.status}${day.date.slice(0, 7) === month ? '' : ' is-outside'}${day.date === today ? ' is-today' : ''}${day.date === date ? ' is-selected' : ''}`}
                aria-label={label}
                aria-current={day.date === today ? 'date' : undefined}
                onClick={() => onOpen(day.date)}
              >
                <span className="kmonth__date">{Number(day.date.slice(8))}</span>
                {note ? (
                  <span className="kmonth__note">{dayStatusLabels[day.status]}</span>
                ) : (
                  <span className="kmonth__counts">
                    {booked > 0 && <span className="kcount kcount--booked">{booked} booked</span>}
                    {day.counts.available > 0 ? <span className="kcount kcount--available">{day.counts.available} free</span> : <span className="kcount">No free slots</span>}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function SlotButton({ slot, timezone, onOpen, compact = false }: { slot: CalendarSlot; timezone: string; onOpen: () => void; compact?: boolean }) {
  const who = slot.appointment ? (slot.appointment.patientName ?? (slot.appointment.phone ? formatPhone(slot.appointment.phone) : 'No phone number')) : null;
  const reason = slot.status === 'unavailable' && slot.reason ? unavailableReasonLabels[slot.reason] : slot.status === 'cancelled' ? (slot.bookable ? 'Free to book again' : 'Not bookable') : null;
  return (
    <button type="button" className={`kslot kslot--${slot.status}${compact ? ' kslot--compact' : ''}`} onClick={onOpen}>
      <span className="kslot__time">{compact ? timeLabel(slot.startsAt, timezone) : slotRange(slot.startsAt, slot.endsAt, timezone)}</span>
      <span className="kslot__token">Token {slot.token}</span>
      <StatusChip status={slot.status} />
      {!compact && (
        <span className="kslot__who">
          {who}
          {slot.appointment && slot.appointment.patientName && slot.appointment.phone && <span className="muted"> · {formatPhone(slot.appointment.phone)}</span>}
          {slot.appointment && !slot.appointment.phone && slot.appointment.patientName && <span className="muted"> · no phone number</span>}
          {reason && <span className="muted">{reason}</span>}
        </span>
      )}
    </button>
  );
}

function DayHeader({ day }: { day: CalendarDay }) {
  return (
    <div className={`kday__head kday__head--${day.status}`}>
      <p>
        <strong>{dayStatusLabels[day.status]}</strong>
        {day.closure?.reason ? ` · ${day.closure.reason}` : ''}
        {day.hours.length > 0 && <span className="muted"> · Hours {day.hours.map((h) => `${clock(h.start)}–${clock(h.end)}`).join(', ')}</span>}
      </p>
      {day.blocks.map((b) => (
        <p key={b.id} className="text-sm muted">
          Blocked {clock(b.start)}–{clock(b.end)}
          {b.scope === 'clinic' ? ' for the whole clinic' : ''}
          {b.reason ? `: ${b.reason}` : ''}
        </p>
      ))}
      {day.status === 'open' && (
        <p className="text-sm muted">
          {day.counts.available} available · {day.counts.booked} booked · {day.counts.prebooked} pre-booked · {day.counts.cancelled} cancelled · {day.counts.unavailable} unavailable
        </p>
      )}
    </div>
  );
}

function DayView({
  today,
  timezone,
  day,
  onOpenSlot,
  onOpenBooking,
}: {
  today: string;
  timezone: string;
  day: CalendarDay | null;
  onOpenSlot: (date: string, slot: CalendarSlot) => void;
  onOpenBooking: (appointmentId: string) => void;
}) {
  if (!day) return <p role="status">Loading the day…</p>;
  return (
    <section className="kday" aria-label={`${longDate(day.date)}${day.date === today ? ' (today)' : ''}`}>
      <DayHeader day={day} />
      {day.slots.length === 0 && (
        <p className="kempty">{day.status === 'day_off' ? 'The doctor doesn’t work on this day.' : 'No slots on this day.'}</p>
      )}
      {day.slots.length > 0 && (
        <ul className="kslots">
          {day.slots.map((slot) => (
            <li key={slot.token}>
              <SlotButton slot={slot} timezone={timezone} onOpen={() => onOpenSlot(day.date, slot)} />
            </li>
          ))}
        </ul>
      )}
      {day.unmatched.length > 0 && (
        <div className="kday__extra">
          <h4 className="kdialog__subtitle">Other bookings on this day</h4>
          <p className="text-sm muted">Their tokens are no longer in this day’s hours (the hours changed after they were made).</p>
          <ul className="kslots">
            {day.unmatched.map((a) => (
              <li key={a.id}>
                <button type="button" className={`kslot kslot--${a.status === 'cancelled' ? 'cancelled' : a.status === 'prebooked' ? 'prebooked' : 'booked'}`} onClick={() => onOpenBooking(a.id)}>
                  <span className="kslot__time">{slotRange(a.startsAt, a.endsAt, timezone)}</span>
                  <span className="kslot__token">Token {a.token}</span>
                  <StatusChip status={a.status === 'cancelled' ? 'cancelled' : a.status === 'prebooked' ? 'prebooked' : 'booked'} />
                  <span className="kslot__who">{a.patientName ?? (a.phone ? formatPhone(a.phone) : 'No phone number')}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function WeekView({
  today,
  timezone,
  days,
  onOpenDay,
  onOpenSlot,
}: {
  today: string;
  timezone: string;
  days: CalendarDay[] | null;
  onOpenDay: (date: string) => void;
  onOpenSlot: (date: string, slot: CalendarSlot) => void;
}) {
  if (!days) return <p role="status">Loading the week…</p>;
  return (
    <div className="kweek">
      {days.map((day) => (
        <section key={day.date} className={`kweek__day${day.date === today ? ' is-today' : ''}`} aria-label={longDate(day.date)}>
          <button type="button" className="kweek__head" onClick={() => onOpenDay(day.date)}>
            <span className="kweek__name">{shortDate(day.date)}</span>
            <span className="kweek__summary">{dayNote(day) ?? `${day.counts.available} free · ${day.counts.booked + day.counts.prebooked} booked`}</span>
          </button>
          {day.slots.length > 0 && day.status !== 'day_off' ? (
            <ul className="kweek__slots">
              {day.slots.map((slot) => (
                <li key={slot.token}>
                  <SlotButton slot={slot} timezone={timezone} compact onOpen={() => onOpenSlot(day.date, slot)} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="kweek__empty">{dayStatusLabels[day.status]}</p>
          )}
        </section>
      ))}
    </div>
  );
}
