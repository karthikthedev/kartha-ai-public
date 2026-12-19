import { useEffect, useId, useState, type SyntheticEvent } from 'react';
import { bookingChannelLabels, CANCEL_BOOKING_QUESTION, limits, unavailableReasonLabels } from '../../../shared/domain';
import { api, ApiError, formatDateTime, formatPhone, type AppointmentWithDoctor, type BookingSms, type CalendarSlot, type HistoryEntry } from '../api';
import { shortDate, slotRange } from './format';
import { smsAdminDetail, smsSummary } from './sms';
import { AppointmentChip, Modal, Notice, StatusChip } from './ui';

/** What the dialog is about: a slot in a doctor's calendar, or a booking picked from a list. */
export type DialogTarget = { kind: 'slot'; doctorId: string; doctorName: string; date: string; slot: CalendarSlot } | { kind: 'appointment'; appointmentId: string };

type Detail = { appointment: AppointmentWithDoctor; history: HistoryEntry[]; sms?: BookingSms | null };
type Feedback = { text: string; tone: 'info' | 'error' } | null;

const historyLabels: Record<HistoryEntry['event'], string> = { created: 'Created', confirmed: 'Confirmed', updated: 'Details changed', cancelled: 'Cancelled' };

/**
 * One slot or booking, with what can be done to it: pre-book or book a free slot, confirm a pre-booking,
 * change the patient's details, or cancel (after the exact question, with Confirm Cancellation and Go
 * Back). Every change is made by the server, which may refuse it (someone else just took the slot), and
 * `onChanged` then refreshes whatever opened the dialog.
 */
export default function BookingDialog({
  base,
  timezone,
  target,
  onClose,
  onChanged,
}: {
  /** "/api" for the clinic, "/api/admin/clinics/<id>" for Kartha's admin. */
  base: string;
  timezone: string;
  target: DialogTarget | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const id = useId();
  const initialId = target?.kind === 'appointment' ? target.appointmentId : (target?.slot.appointment?.id ?? null);
  const [appointmentId, setAppointmentId] = useState<string | null>(initialId);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [mode, setMode] = useState<'view' | 'edit' | 'cancel'>('view');
  const [form, setForm] = useState({ patientName: '', phone: '', notes: '' });
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  useEffect(() => {
    setAppointmentId(initialId);
    setMode('view');
    setForm({ patientName: '', phone: '', notes: '' });
    setReason('');
    setErrors({});
    setFeedback(null);
  }, [target, initialId]);

  useEffect(() => {
    setDetail(null);
    if (!appointmentId) return;
    let live = true;
    api<Detail>('GET', `${base}/appointments/${appointmentId}`)
      .then((d) => live && setDetail(d))
      .catch((e) => live && setFeedback({ text: e instanceof ApiError ? e.message : 'Could not load this booking.', tone: 'error' }));
    return () => {
      live = false;
    };
  }, [appointmentId, base]);

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setErrors({});
    setFeedback(null);
    try {
      setFeedback({ text: await action(), tone: 'info' });
      onChanged();
    } catch (e) {
      if (e instanceof ApiError) {
        setErrors(e.fields);
        setFeedback({ text: e.message, tone: 'error' });
        if (e.code === 'slot_taken' || e.code === 'slot_unavailable' || e.code === 'already_cancelled') onChanged();
      } else setFeedback({ text: 'Something went wrong. Please try again.', tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  const slot = target?.kind === 'slot' ? target.slot : null;
  const book = (status: 'prebooked' | 'booked') => (event?: SyntheticEvent) => {
    event?.preventDefault();
    if (target?.kind !== 'slot') return;
    void run(async () => {
      const res = await api<{ appointment: { id: string } }>('POST', `${base}/appointments`, {
        doctorId: target.doctorId,
        date: target.date,
        token: target.slot.token,
        status,
        ...form,
      });
      setAppointmentId(res.appointment.id);
      return status === 'prebooked' ? 'Slot pre-booked. It stays held until you confirm or cancel it.' : 'Slot booked.';
    });
  };

  const reload = async () => setDetail(await api<Detail>('GET', `${base}/appointments/${appointmentId}`));

  const confirm = () =>
    run(async () => {
      await api('POST', `${base}/appointments/${appointmentId}/confirm`);
      await reload();
      return 'Pre-booking confirmed.';
    });

  const saveDetails = (event: SyntheticEvent) => {
    event.preventDefault();
    void run(async () => {
      await api('PATCH', `${base}/appointments/${appointmentId}`, form);
      await reload();
      setMode('view');
      return 'Details saved.';
    });
  };

  const cancel = () =>
    run(async () => {
      await api('POST', `${base}/appointments/${appointmentId}/cancel`, { reason });
      await reload();
      setMode('view');
      return 'Booking cancelled. The slot is free to book again.';
    });

  const appointment = detail?.appointment ?? null;
  const smsLine = appointment ? smsSummary(detail?.sms ?? null, appointment.smsStatus, formatDateTime) : null;
  const smsDetail = smsAdminDetail(detail?.sms ?? null, formatDateTime);
  const title = appointment
    ? `Token ${appointment.token} · ${shortDate(appointment.date)}, ${slotRange(appointment.startsAt, appointment.endsAt, timezone)}`
    : slot && target?.kind === 'slot'
      ? `Token ${slot.token} · ${shortDate(target.date)}, ${slotRange(slot.startsAt, slot.endsAt, timezone)}`
      : 'Booking';

  const field = (name: keyof typeof form, label: string, hint?: string, type = 'text') => (
    <div className="kfield">
      <label htmlFor={`${id}-${name}`}>{label}</label>
      {name === 'notes' ? (
        <textarea
          id={`${id}-${name}`}
          rows={2}
          maxLength={limits.appointmentNotesChars}
          value={form[name]}
          onChange={(e) => setForm({ ...form, [name]: e.target.value })}
          aria-invalid={errors[name] ? true : undefined}
          aria-describedby={errors[name] || hint ? `${id}-${name}-note` : undefined}
        />
      ) : (
        <input
          id={`${id}-${name}`}
          type={type}
          inputMode={type === 'tel' ? 'tel' : undefined}
          autoComplete="off"
          maxLength={name === 'patientName' ? limits.patientNameChars : 30}
          value={form[name]}
          onChange={(e) => setForm({ ...form, [name]: e.target.value })}
          aria-invalid={errors[name] ? true : undefined}
          aria-describedby={errors[name] || hint ? `${id}-${name}-note` : undefined}
        />
      )}
      {(errors[name] || hint) && (
        <p id={`${id}-${name}-note`} className={errors[name] ? 'kfield__error' : 'kfield__hint'}>
          {errors[name] ?? hint}
        </p>
      )}
    </div>
  );

  const patientFields = (
    <>
      {field('patientName', 'Patient name (optional)')}
      {field('phone', 'Phone number (optional)', 'Leave it blank if you don’t have it yet.', 'tel')}
      {field('notes', 'Notes (optional)')}
    </>
  );

  return (
    <Modal open={target !== null} title={title} onClose={onClose}>
      {target?.kind === 'slot' && <p className="kdialog__meta">{target.doctorName}</p>}

      {/* A free slot: pre-book or book it. */}
      {!appointmentId && slot && slot.bookable && (
        <form className="kform" onSubmit={book('prebooked')} noValidate>
          <p className="muted text-sm">
            <StatusChip status={slot.status === 'cancelled' ? 'cancelled' : 'available'} label={slot.status === 'cancelled' ? 'Cancelled · free again' : 'Available'} /> A
            pre-booking holds this slot for the patient until you confirm or cancel it. It doesn’t expire on its own, and callers can’t book the slot meanwhile.
          </p>
          {patientFields}
          <Notice message={feedback?.text ?? ''} tone={feedback?.tone} />
          <div className="kform__actions">
            <button type="submit" className="btn btn--primary" disabled={busy}>
              Pre-book Slot
            </button>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={book('booked')}>
              Book and confirm
            </button>
          </div>
        </form>
      )}

      {/* A slot that can't be booked. */}
      {!appointmentId && slot && !slot.bookable && (
        <>
          <p>
            <StatusChip status={slot.status} /> {slot.reason ? `${unavailableReasonLabels[slot.reason]}: this slot can’t be booked.` : 'This slot can’t be booked.'}
          </p>
          <Notice message={feedback?.text ?? ''} tone={feedback?.tone} />
        </>
      )}

      {/* Earlier cancelled bookings of this token. */}
      {!appointmentId && slot && slot.cancelled.length > 0 && (
        <div className="kdialog__section">
          <h4 className="kdialog__subtitle">Cancelled earlier</h4>
          <ul className="khistory">
            {slot.cancelled.map((c) => (
              <li key={c.id}>
                {c.patientName ?? 'No name'} · {c.phone ? formatPhone(c.phone) : 'no phone number'} · cancelled {c.cancelledAt ? formatDateTime(c.cancelledAt) : ''}
                {c.cancelReason ? ` (${c.cancelReason})` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {appointmentId && !appointment && !feedback && <p role="status">Loading the booking…</p>}

      {appointment && mode === 'view' && (
        <>
          <dl className="kbooking">
            <div>
              <dt>Status</dt>
              <dd>
                <AppointmentChip status={appointment.status} />
              </dd>
            </div>
            <div>
              <dt>Doctor</dt>
              <dd>{appointment.doctorName}</dd>
            </div>
            <div>
              <dt>Patient</dt>
              <dd>{appointment.patientName ?? <span className="muted">No name given</span>}</dd>
            </div>
            <div>
              <dt>Phone</dt>
              <dd>{appointment.phone ? <a href={`tel:${appointment.phone}`}>{formatPhone(appointment.phone)}</a> : <span className="muted">No phone number</span>}</dd>
            </div>
            <div>
              <dt>Booked through</dt>
              <dd>{bookingChannelLabels[appointment.channel]}</dd>
            </div>
            {smsLine && (
              <div className="kbooking__wide">
                <dt>Confirmation SMS</dt>
                <dd>
                  {smsLine}
                  {smsDetail && (
                    <>
                      <br />
                      <span className="muted">{smsDetail}</span>
                    </>
                  )}
                </dd>
              </div>
            )}
            {appointment.notes && (
              <div className="kbooking__wide">
                <dt>Notes</dt>
                <dd>{appointment.notes}</dd>
              </div>
            )}
            {appointment.status === 'cancelled' && (
              <div className="kbooking__wide">
                <dt>Cancelled</dt>
                <dd>
                  {appointment.cancelledAt && formatDateTime(appointment.cancelledAt)}
                  {appointment.cancelReason ? ` · ${appointment.cancelReason}` : ''}
                </dd>
              </div>
            )}
          </dl>
          <Notice message={feedback?.text ?? ''} tone={feedback?.tone} />
          {appointment.status !== 'cancelled' && (
            <div className="kform__actions">
              {appointment.status === 'prebooked' && (
                <button type="button" className="btn btn--primary" disabled={busy} onClick={confirm}>
                  Confirm booking
                </button>
              )}
              <button
                type="button"
                className="btn btn--secondary"
                disabled={busy}
                onClick={() => {
                  setForm({ patientName: appointment.patientName ?? '', phone: appointment.phone ?? '', notes: appointment.notes ?? '' });
                  setErrors({});
                  setFeedback(null);
                  setMode('edit');
                }}
              >
                Edit details
              </button>
              <button
                type="button"
                className="btn btn--secondary kbtn--danger"
                disabled={busy}
                onClick={() => {
                  setReason('');
                  setFeedback(null);
                  setMode('cancel');
                }}
              >
                Cancel booking
              </button>
            </div>
          )}
          {detail && detail.history.length > 0 && (
            <div className="kdialog__section">
              <h4 className="kdialog__subtitle">History</h4>
              <ol className="khistory">
                {detail.history.map((h, i) => (
                  <li key={i}>
                    <strong>{historyLabels[h.event]}</strong> by {h.by} · {formatDateTime(h.at)}
                    {h.event === 'created' && h.details?.status === 'prebooked' ? ' (pre-booking)' : ''}
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      )}

      {appointment && mode === 'edit' && (
        <form className="kform" onSubmit={saveDetails} noValidate>
          {patientFields}
          <Notice message={feedback?.text ?? ''} tone={feedback?.tone} />
          <div className="kform__actions">
            <button type="submit" className="btn btn--primary" disabled={busy}>
              Save details
            </button>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => setMode('view')}>
              Back
            </button>
          </div>
        </form>
      )}

      {appointment && mode === 'cancel' && (
        <div className="kconfirm" role="group" aria-labelledby={`${id}-question`}>
          <p id={`${id}-question`} className="kconfirm__question">
            {CANCEL_BOOKING_QUESTION}
          </p>
          <p className="text-sm muted">
            Token {appointment.token} with {appointment.doctorName}, {shortDate(appointment.date)} at {slotRange(appointment.startsAt, appointment.endsAt, timezone)}
            {appointment.patientName ? ` for ${appointment.patientName}` : ''}. The booking is kept in the history, and the slot becomes free to book again.
          </p>
          <div className="kfield">
            <label htmlFor={`${id}-reason`}>Reason (optional)</label>
            <input id={`${id}-reason`} maxLength={limits.cancelReasonChars} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <Notice message={feedback?.text ?? ''} tone={feedback?.tone} />
          <div className="kform__actions">
            <button type="button" className="btn btn--primary kbtn--danger-solid" disabled={busy} onClick={cancel}>
              Confirm Cancellation
            </button>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => setMode('view')}>
              Go Back
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
