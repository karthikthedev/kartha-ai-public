import { useId, useState, type SyntheticEvent } from 'react';
import { api, ApiError } from './api';
import { Field, Unavailable, useRecoveryOptions } from './recovery-parts';
import './app.css';

/** Asks for a password reset link. The answer is the same whether or not the address has an account. */
export default function ForgotPasswordForm() {
  const options = useRecoveryOptions();
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState('');
  const [requestedFor, setRequestedFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    setMessage('');
    try {
      await api('POST', '/api/auth/password/forgot', { email });
      setRequestedFor(email.trim().toLowerCase());
    } catch (e) {
      if (e instanceof ApiError) {
        setError(e.fields.email);
        setMessage(e.message);
      } else setMessage('Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (options === undefined) return <p className="muted">Loading…</p>;
  if (!options?.passwordReset) return <Unavailable what="Password reset by email" />;

  if (requestedFor) {
    return (
      <p className="kform__message" role="status">
        If an account uses <strong>{requestedFor}</strong>, we’ll email it a link to choose a new password. The link works once, for 30 minutes. If
        nothing arrives within a few minutes, check your spam folder, or <a href="/app/forgot-email">find the email you signed up with</a>.
      </p>
    );
  }

  return (
    <form className="kauth" onSubmit={submit} noValidate>
      <Field
        id={`${id}-email`}
        label="Email you sign in with"
        type="email"
        autoComplete="email"
        required
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        error={error}
      />
      {message && (
        <p className="kform__message" role="alert">
          {message}
        </p>
      )}
      <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
        {busy ? 'Please wait…' : 'Email me a reset link'}
      </button>
    </form>
  );
}
