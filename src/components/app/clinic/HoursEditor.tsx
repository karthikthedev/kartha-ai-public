import { useId, useState } from 'react';
import { WEEKDAY_NAMES } from '../../../shared/domain';
import { api, ApiError, formatPhone, type DoctorWithHours, type ScheduleImpact, type WeeklyHours } from '../api';
import { shortDate, slotRange } from './format';
import { Modal, Notice } from './ui';

const ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first
const SLOT_LENGTHS = [5, 10, 15, 20, 25, 30, 40, 45, 60, 90, 120];

type Session = { start: string; end: string };

/**
 * A doctor's weekly hours and slot length. "Check the change" asks the server what it would do (tokens
 * per day, and any upcoming booking whose time would move); saving is refused while such bookings
 * exist, so changing hours never moves or drops a booking silently.
 */
export default function HoursEditor({ base, timezone, doctor, onClose, onSaved }: { base: string; timezone: string; doctor: DoctorWithHours; onClose: () => void; onSaved: () => void }) {
  const id = useId();
  const [week, setWeek] = useState<Record<number, Session[]>>(() => {
    const byDay: Record<number, Session[]> = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
    for (const h of doctor.hours) byDay[h.weekday].push({ start: h.start, end: h.end });
    return byDay;
  });
  const [slotMinutes, setSlotMinutes] = useState(doctor.slotMinutes);
  const [impact, setImpact] = useState<ScheduleImpact | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [busy, setBusy] = useState(false);

  const hours = (): WeeklyHours => ORDER.flatMap((weekday) => week[weekday].filter((s) => s.start && s.end).map((s) => ({ weekday, ...s })));
  const change = (weekday: number, sessions: Session[]) => {
    setWeek({ ...week, [weekday]: sessions });
    setImpact(null);
    setMessage(null);
  };
  const copyMonday = () => {
    const monday = week[1];
    setWeek({ ...week, 2: [...monday], 3: [...monday], 4: [...monday], 5: [...monday], 6: [...monday] });
    setImpact(null);
  };

  async function submit(preview: boolean) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await api<ScheduleImpact>('PUT', `${base}/doctors/${doctor.id}/schedule`, { hours: hours(), slotMinutes, preview });
      setImpact(result);
      if (!preview) {
        onSaved();
        setMessage({ text: 'Working hours saved. The calendar and the phone menu use them from now on.', tone: 'info' });
      } else if (result.conflicts.length) {
        setMessage({ text: 'This change would move upcoming bookings (below). Cancel or rebook them first, or keep their times.', tone: 'error' });
      } else setMessage({ text: 'No upcoming booking would move. You can save this change.', tone: 'info' });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'schedule_conflict') {
        setImpact({ saved: false, conflicts: (e.details.conflicts as ScheduleImpact['conflicts']) ?? [], days: impact?.days ?? [] });
      }
      setMessage({ text: e instanceof ApiError ? Object.values(e.fields)[0] ?? e.message : 'Could not save the hours.', tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Working hours: ${doctor.name}`} onClose={onClose} wide>
      <p className="text-sm muted">
        Tokens are numbered through the day, morning first. Changing a start time or the slot length moves every later token, so it can’t be saved while an upcoming booking would move.
      </p>
      <div className="kfield kfield--inline">
        <label htmlFor={`${id}-slot`}>Slot length</label>
        <select
          id={`${id}-slot`}
          value={slotMinutes}
          onChange={(e) => {
            setSlotMinutes(Number(e.target.value));
            setImpact(null);
          }}
        >
          {[...new Set([...SLOT_LENGTHS, doctor.slotMinutes])]
            .sort((a, b) => a - b)
            .map((m) => (
              <option key={m} value={m}>
                {m} minutes
              </option>
            ))}
        </select>
      </div>
      <div className="khours">
        {ORDER.map((weekday) => (
          <fieldset key={weekday} className="khours__day">
            <legend>{WEEKDAY_NAMES[weekday]}</legend>
            {week[weekday].length === 0 && <p className="text-sm muted">Day off</p>}
            {week[weekday].map((session, i) => (
              <div key={i} className="khours__session">
                <div className="kfield">
                  <label htmlFor={`${id}-${weekday}-${i}-start`}>From</label>
                  <input
                    id={`${id}-${weekday}-${i}-start`}
                    type="time"
                    value={session.start}
                    onChange={(e) => change(weekday, week[weekday].map((s, j) => (j === i ? { ...s, start: e.target.value } : s)))}
                  />
                </div>
                <div className="kfield">
                  <label htmlFor={`${id}-${weekday}-${i}-end`}>To</label>
                  <input
                    id={`${id}-${weekday}-${i}-end`}
                    type="time"
                    value={session.end}
                    onChange={(e) => change(weekday, week[weekday].map((s, j) => (j === i ? { ...s, end: e.target.value } : s)))}
                  />
                </div>
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => change(weekday, week[weekday].filter((_, j) => j !== i))}>
                  Remove<span className="visually-hidden"> {WEEKDAY_NAMES[weekday]} session {i + 1}</span>
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => change(weekday, [...week[weekday], week[weekday].length ? { start: '17:00', end: '20:00' } : { start: '10:00', end: '13:00' }])}
            >
              Add session<span className="visually-hidden"> on {WEEKDAY_NAMES[weekday]}</span>
            </button>
          </fieldset>
        ))}
      </div>
      <div className="kform__actions">
        <button type="button" className="btn btn--secondary btn--sm" onClick={copyMonday}>
          Copy Monday to Tuesday–Saturday
        </button>
      </div>

      {impact && impact.days.length > 0 && (
        <table className="ktable">
          <caption className="text-sm muted">Tokens per day</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Now</th>
              <th scope="col">After the change</th>
            </tr>
          </thead>
          <tbody>
            {ORDER.map((weekday) => {
              const day = impact.days.find((d) => d.weekday === weekday);
              return (
                <tr key={weekday}>
                  <th scope="row">{WEEKDAY_NAMES[weekday]}</th>
                  <td>{day?.tokensBefore ?? 0}</td>
                  <td>{day?.tokensAfter ?? 0}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {impact && impact.conflicts.length > 0 && (
        <div className="kconflicts" role="group" aria-label="Bookings this change would move">
          <h4 className="kdialog__subtitle">Bookings this change would move</h4>
          <ul>
            {impact.conflicts.map(({ appointment: a, newTime }) => (
              <li key={a.id}>
                {shortDate(a.date)}, token {a.token} ({slotRange(a.startsAt, a.endsAt, timezone)}) · {a.patientName ?? 'No name'}
                {a.phone ? ` · ${formatPhone(a.phone)}` : ''} → {newTime ? `would become ${slotRange(newTime.startsAt, newTime.endsAt, timezone)}` : 'this token would no longer exist'}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Notice message={message?.text ?? ''} tone={message?.tone} />
      <div className="kform__actions">
        <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => submit(true)}>
          Check the change
        </button>
        <button type="button" className="btn btn--primary" disabled={busy} onClick={() => submit(false)}>
          Save hours
        </button>
      </div>
    </Modal>
  );
}
