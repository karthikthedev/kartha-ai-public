import { useEffect, useId, useState, type SyntheticEvent } from 'react';
import { api, ApiError } from './api';
import { Field } from './recovery-parts';
import './app.css';

type Invite = { email: string; clinicName: string; expiresAt: string };

/**
 * Sets up a clinic owner's account from an invitation link. The token arrives in the URL fragment
 * (never sent to a server with the page) and is removed from the address bar once read. The owner
 * chooses their own password here; nobody else ever knows it.
 */
export default function AcceptInviteForm() {
  const id = useId();
  const [token, setToken] = useState<string | null>();
  const [invite, setInvite] = useState<Invite | null>(null);
  const [problem, setProblem] = useState('');
  const [form, setForm] = useState({ name: '', password: '', confirm: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const match = /(?:^#|&)token=([A-Za-z0-9_-]+)/.exec(window.location.hash);
    setToken(match?.[1] ?? null);
    if (match) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  useEffect(() => {
    if (!token) return;
    api<{ invite: Invite }>('POST', '/api/auth/invite/check', { token })
      .then((r) => setInvite(r.invite))
      .catch((e) => setProblem(e instanceof ApiError ? e.message : 'Could not check the invitation. Please try again.'));
  }, [token]);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setErrors({});
    setMessage('');
    if (form.password !== form.confirm) {
      setErrors({ confirm: 'The two passwords don’t match.' });
      return;
    }
    setBusy(true);
    try {
      await api('POST', '/api/auth/invite/accept', { token, name: form.name, password: form.password });
      window.location.assign('/app');
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.code === 'invalid_invite') setProblem(e.message);
        setErrors(e.fields);
        setMessage(e.message);
      } else setMessage('Something went wrong. Please try again.');
      setBusy(false);
    }
  }

  if (token === undefined) return <p className="muted">Loading…</p>;
  if (token === null || problem) {
    return (
      <p className="kform__message" role="alert">
        {problem || 'This page needs the invitation link Kartha sent you.'} Already have an account? <a href="/app/login">Sign in</a>.
      </p>
    );
  }
  if (!invite) return <p className="muted">Checking your invitation…</p>;

  return (
    <form className="kauth" onSubmit={submit} noValidate>
      <p className="kform__message">
        You’re setting up the account <strong>{invite.email}</strong> for <strong>{invite.clinicName}</strong>.
      </p>
      <Field id={`${id}-name`} label="Your name" autoComplete="name" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} error={errors.name} />
      <Field
        id={`${id}-password`}
        label="Choose a password"
        type="password"
        autoComplete="new-password"
        required
        value={form.password}
        onChange={(e) => setForm({ ...form, password: e.target.value })}
        error={errors.password}
        hint="At least 10 characters."
      />
      <Field
        id={`${id}-confirm`}
        label="Password again"
        type="password"
        autoComplete="new-password"
        required
        value={form.confirm}
        onChange={(e) => setForm({ ...form, confirm: e.target.value })}
        error={errors.confirm}
      />
      {message && (
        <p className="kform__message" role="alert">
          {message}
        </p>
      )}
      <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
        {busy ? 'Please wait…' : 'Create my account'}
      </button>
    </form>
  );
}
