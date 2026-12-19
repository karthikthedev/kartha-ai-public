import { useEffect, useId, useState, type SyntheticEvent } from 'react';
import { api, ApiError, type Me } from './api';
import './app.css';

type Field = { name: string; label: string; type: string; autoComplete: string; hint?: string };

const fields: Record<'login' | 'signup', Field[]> = {
  login: [
    { name: 'email', label: 'Email', type: 'email', autoComplete: 'email' },
    { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password' },
  ],
  signup: [
    { name: 'name', label: 'Your name', type: 'text', autoComplete: 'name' },
    { name: 'email', label: 'Email', type: 'email', autoComplete: 'email' },
    { name: 'password', label: 'Password', type: 'password', autoComplete: 'new-password', hint: 'At least 10 characters.' },
    { name: 'signupCode', label: 'Invite code', type: 'text', autoComplete: 'off', hint: 'Kartha is invite-only during early access.' },
  ],
};

/** Where to go after signing in: the admin dashboard when the link asked for it, otherwise the clinic dashboard. */
const destination = () => (new URLSearchParams(window.location.search).get('next') === '/admin' ? '/admin' : '/app');

/** Owner sign-in and sign-up. On success, goes to the dashboard. */
export default function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
  // Every field starts as '' so an untouched field gets the server's friendly "Enter your …" message.
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields[mode].map((f) => [f.name, ''])));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const id = useId();

  // Already signed in? Go straight to the dashboard.
  useEffect(() => {
    api<Me>('GET', '/api/auth/me')
      .then(() => window.location.replace(destination()))
      .catch(() => undefined);
  }, []);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    setMessage('');
    try {
      await api('POST', mode === 'login' ? '/api/auth/login' : '/api/auth/signup', values);
      window.location.assign(destination());
    } catch (e) {
      if (e instanceof ApiError) {
        setErrors(e.fields);
        setMessage(e.message);
      } else setMessage('Something went wrong. Please try again.');
      setBusy(false);
    }
  }

  return (
    <form className="kauth" onSubmit={submit} noValidate>
      {fields[mode].map((f) => {
        const inputId = `${id}-${f.name}`;
        const error = errors[f.name];
        return (
          <div className="kfield" key={f.name}>
            <label htmlFor={inputId}>{f.label}</label>
            <input
              id={inputId}
              name={f.name}
              type={f.type}
              autoComplete={f.autoComplete}
              required
              value={values[f.name] ?? ''}
              onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
              aria-invalid={error ? true : undefined}
              aria-describedby={error || f.hint ? `${inputId}-note` : undefined}
            />
            {(error || f.hint) && (
              <p id={`${inputId}-note`} className={error ? 'kfield__error' : 'kfield__hint'}>
                {error ?? f.hint}
              </p>
            )}
          </div>
        );
      })}
      {message && (
        <p className="kform__message" role="alert">
          {message}
        </p>
      )}
      <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
        {busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}
      </button>
    </form>
  );
}
