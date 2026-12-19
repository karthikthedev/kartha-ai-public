import { useId, useState, type SyntheticEvent } from 'react';
import { api, ApiError } from './api';
import { Field, Unavailable, useRecoveryOptions } from './recovery-parts';
import './app.css';

type Step = 'phone' | 'code' | 'done';

/**
 * Finds the email an owner signs in with, from the mobile number they verified in Settings. A code
 * goes only to verified numbers, and the page says the same thing either way. It only shows the
 * email: resetting the password still needs the link sent to that email.
 */
export default function ForgotEmailForm() {
  const options = useRecoveryOptions();
  const [step, setStep] = useState<Step>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [emails, setEmails] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const id = useId();

  async function call(path: string, body: Record<string, string>, then: (data: { emails?: string[] }) => void) {
    setBusy(true);
    setErrors({});
    setMessage('');
    try {
      then(await api<{ emails?: string[] }>('POST', path, body));
    } catch (e) {
      if (e instanceof ApiError) {
        setErrors(e.fields);
        setMessage(e.message);
      } else setMessage('Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  function requestCode(event: SyntheticEvent) {
    event.preventDefault();
    void call('/api/auth/email/forgot', { phone }, () => {
      setCode('');
      setStep('code');
    });
  }

  function checkCode(event: SyntheticEvent) {
    event.preventDefault();
    void call('/api/auth/email/verify', { phone, code }, (data) => {
      setEmails(data.emails ?? []);
      setStep('done');
    });
  }

  if (options === undefined) return <p className="muted">Loading…</p>;
  if (!options?.emailLookup) return <Unavailable what="Looking up your email by mobile number" />;

  const feedback = message && (
    <p className="kform__message" role="alert">
      {message}
    </p>
  );

  if (step === 'done') {
    return emails.length ? (
      <div className="kform__message" role="status">
        <p>{emails.length === 1 ? 'You sign in with:' : 'This number is verified on these accounts:'}</p>
        <ul>
          {emails.map((email) => (
            <li key={email}>
              <strong>{email}</strong>
            </li>
          ))}
        </ul>
        <p>
          <a href="/app/login">Sign in</a> · <a href="/app/forgot-password">Forgot your password?</a>
        </p>
      </div>
    ) : (
      <p className="kform__message" role="status">
        No account uses this number any more. <a href="/app/account-help">Here’s how we can help</a>.
      </p>
    );
  }

  if (step === 'code') {
    return (
      <form className="kauth" onSubmit={checkCode} noValidate>
        <p className="kform__message" role="status">
          If <strong>{phone}</strong> is verified on a Kartha account, we’ll text a 6-digit code to it. The code works for 10 minutes.
        </p>
        <Field
          id={`${id}-code`}
          label="Code from the SMS"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          required
          value={code}
          onChange={(e) => setCode(e.target.value)}
          error={errors.code}
        />
        {feedback}
        <div className="kform__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? 'Please wait…' : 'Show my email'}
          </button>
          <button type="button" className="btn btn--secondary" onClick={() => setStep('phone')} disabled={busy}>
            Use a different number
          </button>
        </div>
      </form>
    );
  }

  return (
    <form className="kauth" onSubmit={requestCode} noValidate>
      <Field
        id={`${id}-phone`}
        label="Mobile number"
        type="tel"
        inputMode="tel"
        autoComplete="tel-national"
        required
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
        error={errors.phone}
        hint="The mobile number you verified in your Kartha settings."
      />
      {feedback}
      <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
        {busy ? 'Please wait…' : 'Text me a code'}
      </button>
    </form>
  );
}
