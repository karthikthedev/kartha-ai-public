import { useEffect, useId, useState, type SyntheticEvent } from 'react';
import { api, ApiError } from './api';
import { Field } from './recovery-parts';
import './app.css';

/**
 * Sets a new password with the token from a reset link. The token arrives in the URL fragment (never
 * sent to a server) and is removed from the address bar as soon as it has been read.
 */
export default function ResetPasswordForm() {
  const [token, setToken] = useState<string | null>();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [linkExpired, setLinkExpired] = useState(false);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = useId();

  useEffect(() => {
    const match = /(?:^#|&)token=([A-Za-z0-9_-]+)/.exec(window.location.hash);
    setToken(match?.[1] ?? null);
    if (match) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setErrors({});
    setMessage('');
    if (password !== confirm) {
      setErrors({ confirm: 'The two passwords don’t match.' });
      return;
    }
    setBusy(true);
    try {
      await api('POST', '/api/auth/password/reset', { token, password });
      setDone(true);
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.code === 'invalid_token') setLinkExpired(true);
        setErrors(e.fields);
        setMessage(e.message);
      } else setMessage('Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (token === undefined) return <p className="muted">Loading…</p>;
  if (token === null || linkExpired) {
    return (
      <p className="kform__message" role={linkExpired ? 'alert' : 'status'}>
        {linkExpired ? message : 'This page needs the link from your password reset email.'}{' '}
        <a href="/app/forgot-password">Ask for a new link</a>.
      </p>
    );
  }
  if (done) {
    return (
      <p className="kform__message" role="status">
        Your password has been changed and every device was signed out. <a href="/app/login">Sign in</a> with your new password.
      </p>
    );
  }

  return (
    <form className="kauth" onSubmit={submit} noValidate>
      <Field
        id={`${id}-password`}
        label="New password"
        type="password"
        autoComplete="new-password"
        required
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={errors.password}
        hint="At least 10 characters."
      />
      <Field
        id={`${id}-confirm`}
        label="New password again"
        type="password"
        autoComplete="new-password"
        required
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        error={errors.confirm}
      />
      {message && (
        <p className="kform__message" role="alert">
          {message}
        </p>
      )}
      <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
        {busy ? 'Please wait…' : 'Set new password'}
      </button>
    </form>
  );
}
