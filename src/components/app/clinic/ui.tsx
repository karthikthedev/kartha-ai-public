import { useEffect, useId, useRef, type ReactNode } from 'react';
import { appointmentStatusLabels, slotStatusLabels, type AppointmentStatus, type SlotStatus } from '../../../shared/domain';

/** Small pieces shared by the clinic dashboard and the admin dashboard. */

/** A slot's or booking's status: always a text label, with a colour and a mark, never colour alone. */
export function StatusChip({ status, label }: { status: SlotStatus; label?: string }) {
  return <span className={`kchip kchip--${status}`}>{label ?? slotStatusLabels[status]}</span>;
}

/** A booking's own status (pre-booked, booked, arrived, seen, did not come, cancelled) as a chip. */
export function AppointmentChip({ status }: { status: AppointmentStatus }) {
  const look: SlotStatus = status === 'prebooked' ? 'prebooked' : status === 'cancelled' ? 'cancelled' : 'booked';
  return <StatusChip status={look} label={appointmentStatusLabels[status]} />;
}

/**
 * A modal dialog on the browser's own <dialog>: it keeps focus inside, closes on Escape and gives focus
 * back to whatever opened it. `open` decides: Escape asks the parent to close it, and the browser's
 * `close` event (which arrives a moment after closing) only counts when the dialog really is shut while
 * it should be open, so a late event can't close the next dialog opened straight after.
 */
export function Modal({ open, title, onClose, children, wide = false }: { open: boolean; title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`kdialog${wide ? ' kdialog--wide' : ''}`}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (open && !ref.current?.open) onClose();
      }}
    >
      {open && (
        <>
          <div className="kdialog__head">
            <h3 id={titleId} className="kdialog__title">
              {title}
            </h3>
            <button type="button" className="kdialog__close" onClick={onClose} aria-label="Close">
              ×
            </button>
          </div>
          <div className="kdialog__body">{children}</div>
        </>
      )}
    </dialog>
  );
}

/** A message after an action: polite for news, assertive for problems. */
export function Notice({ message, tone = 'info' }: { message: string; tone?: 'info' | 'error' }) {
  if (!message) return null;
  return (
    <p className={`kform__message${tone === 'error' ? ' kform__message--error' : ''}`} role={tone === 'error' ? 'alert' : 'status'}>
      {message}
    </p>
  );
}

/** Calls `load` now, every `seconds` while the page is visible, and when the tab comes back into view. */
export function useAutoRefresh(load: () => void, seconds = 30) {
  useEffect(() => {
    load();
    const tick = () => {
      if (document.visibilityState === 'visible') load();
    };
    const timer = window.setInterval(tick, seconds * 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [load, seconds]);
}
