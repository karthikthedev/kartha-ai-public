import { useEffect, useState, type InputHTMLAttributes } from 'react';
import { site } from '../../config/site';
import { api, type RecoveryOptions } from './api';

/** Pieces shared by the account recovery forms and the account settings. */

/** Which recovery options the server has switched on: undefined while loading, null if it can't be reached. */
export function useRecoveryOptions(): RecoveryOptions | null | undefined {
  const [options, setOptions] = useState<RecoveryOptions | null>();
  useEffect(() => {
    api<RecoveryOptions>('GET', '/api/auth/recovery')
      .then(setOptions)
      .catch(() => setOptions(null));
  }, []);
  return options;
}

/** Said instead of a form whose provider (email or SMS) isn't configured: no pretend flows. */
export function Unavailable({ what }: { what: string }) {
  return (
    <p className="kform__message" role="status">
      {what} isn’t available yet. Email us at <a href={`mailto:${site.email}`}>{site.email}</a> and we’ll help you get back into your account.
    </p>
  );
}

type FieldProps = {
  id: string;
  label: string;
  error?: string;
  hint?: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'id'>;

/** A labelled input with its hint or error, wired up for screen readers. */
export function Field({ id, label, error, hint, ...input }: FieldProps) {
  const note = error ?? hint;
  return (
    <div className="kfield">
      <label htmlFor={id}>{label}</label>
      <input id={id} aria-invalid={error ? true : undefined} aria-describedby={note ? `${id}-note` : undefined} {...input} />
      {note && (
        <p id={`${id}-note`} className={error ? 'kfield__error' : 'kfield__hint'}>
          {note}
        </p>
      )}
    </div>
  );
}
