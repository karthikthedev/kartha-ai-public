import { useId, useState, type SyntheticEvent } from 'react';
import { api, ApiError, formatPhone, type Me } from './api';
import { Field, useRecoveryOptions } from './recovery-parts';

type User = Me['user'];
type FormState = { errors: Record<string, string>; message: string; busy: boolean };
const idle: FormState = { errors: {}, message: '', busy: false };

/** Runs one account request and turns its outcome into form state. */
async function run(setState: (s: FormState) => void, request: () => Promise<string>) {
  setState({ ...idle, busy: true });
  try {
    setState({ ...idle, message: await request() });
  } catch (e) {
    setState(e instanceof ApiError ? { errors: e.fields, message: e.message, busy: false } : { ...idle, message: 'Something went wrong. Please try again.' });
  }
}

const Feedback = ({ state }: { state: FormState }) =>
  state.message ? (
    <p className="kform__message" role="status">
      {state.message}
    </p>
  ) : null;

/** The signed-in owner's own account: password, verified mobile number and sessions. */
export default function AccountSettings({ user, onChange }: { user: User; onChange: (user: User) => void }) {
  const id = useId();
  const options = useRecoveryOptions();
  return (
    <section className="card ksettings__account" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`} className="h3">
        Your account
      </h3>
      <p className="muted">
        You sign in as <strong>{user.email}</strong>. If you ever lose access to both this email and your phone,{' '}
        <a href="/app/account-help">here’s how we can help</a>.
      </p>
      <ChangePassword />
      <MobileNumber user={user} smsAvailable={Boolean(options?.emailLookup)} onChange={onChange} />
      <SignOutEverywhere />
    </section>
  );
}

function ChangePassword() {
  const id = useId();
  const [form, setForm] = useState({ currentPassword: '', newPassword: '' });
  const [state, setState] = useState(idle);

  function submit(event: SyntheticEvent) {
    event.preventDefault();
    void run(setState, async () => {
      await api('POST', '/api/account/password', form);
      setForm({ currentPassword: '', newPassword: '' });
      return 'Password changed. Every other device was signed out.';
    });
  }

  return (
    <form className="kaccount__part" onSubmit={submit} noValidate aria-labelledby={`${id}-heading`}>
      <h4 id={`${id}-heading`}>Change password</h4>
      <Field
        id={`${id}-current`}
        label="Current password"
        type="password"
        autoComplete="current-password"
        value={form.currentPassword}
        onChange={(e) => setForm({ ...form, currentPassword: e.target.value })}
        error={state.errors.currentPassword}
      />
      <Field
        id={`${id}-new`}
        label="New password"
        type="password"
        autoComplete="new-password"
        value={form.newPassword}
        onChange={(e) => setForm({ ...form, newPassword: e.target.value })}
        error={state.errors.newPassword}
        hint="At least 10 characters."
      />
      <Feedback state={state} />
      <div className="kform__actions">
        <button type="submit" className="btn btn--primary btn--sm" disabled={state.busy}>
          Change password
        </button>
      </div>
    </form>
  );
}

function MobileNumber({ user, smsAvailable, onChange }: { user: User; smsAvailable: boolean; onChange: (user: User) => void }) {
  const id = useId();
  const [step, setStep] = useState<'view' | 'enter' | 'code'>('view');
  const [form, setForm] = useState({ phone: '', currentPassword: '', code: '' });
  const [state, setState] = useState(idle);

  function sendCode(event: SyntheticEvent) {
    event.preventDefault();
    void run(setState, async () => {
      const res = await api<{ phone: string; unconfirmed?: boolean }>('POST', '/api/account/phone', { phone: form.phone, currentPassword: form.currentPassword });
      setForm({ ...form, currentPassword: '', code: '' });
      setStep('code');
      // Accepted by the SMS provider is all we know; delivery isn't confirmed. Unconfirmed: not even that.
      if (res.unconfirmed) {
        return `The SMS provider didn't confirm whether it accepted a code for ${res.phone}. If a code arrives, it works for 10 minutes; if none arrives in a few minutes, ask for a new code.`;
      }
      return `The SMS provider accepted a code for ${res.phone}. It can take a minute to arrive, and works for 10 minutes.`;
    });
  }

  function confirm(event: SyntheticEvent) {
    event.preventDefault();
    void run(setState, async () => {
      const res = await api<{ user: Pick<User, 'phone' | 'phoneVerifiedAt'> }>('POST', '/api/account/phone/verify', { code: form.code });
      onChange({ ...user, ...res.user });
      setStep('view');
      return 'Mobile number verified.';
    });
  }

  function remove(event: SyntheticEvent) {
    event.preventDefault();
    void run(setState, async () => {
      await api('POST', '/api/account/phone/remove', { currentPassword: form.currentPassword });
      onChange({ ...user, phone: null, phoneVerifiedAt: null });
      setForm({ ...form, currentPassword: '' });
      return 'Mobile number removed.';
    });
  }

  return (
    <div className="kaccount__part">
      <h4 id={`${id}-heading`}>Mobile number</h4>
      <p className="text-sm muted">
        {user.phone
          ? `Verified: ${formatPhone(user.phone)}. If you forget which email you sign in with, a code sent to this number can show it to you.`
          : 'Add a mobile number so that, if you forget which email you sign in with, a code sent to it can show it to you.'}
      </p>

      {step === 'view' && (
        <>
          {smsAvailable ? (
            <div className="kform__actions">
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setStep('enter')}>
                {user.phone ? 'Change number' : 'Add a mobile number'}
              </button>
            </div>
          ) : (
            <p className="text-sm muted">Adding a mobile number isn’t available yet.</p>
          )}
          {user.phone && (
            <form className="kfield--inline" onSubmit={remove} noValidate aria-labelledby={`${id}-heading`}>
              <Field
                id={`${id}-remove-password`}
                label="Current password (to remove the number)"
                type="password"
                autoComplete="current-password"
                value={form.currentPassword}
                onChange={(e) => setForm({ ...form, currentPassword: e.target.value })}
                error={state.errors.currentPassword}
              />
              <button type="submit" className="btn btn--secondary btn--sm kbtn--danger" disabled={state.busy}>
                Remove
              </button>
            </form>
          )}
        </>
      )}

      {step === 'enter' && (
        <form className="kaccount__part" onSubmit={sendCode} noValidate aria-labelledby={`${id}-heading`}>
          <Field
            id={`${id}-phone`}
            label="Mobile number"
            type="tel"
            inputMode="tel"
            autoComplete="tel-national"
            value={form.phone}
            onChange={(e) => setForm({ ...form, phone: e.target.value })}
            error={state.errors.phone}
            hint="An Indian mobile number. We’ll text it a 6-digit code."
          />
          <Field
            id={`${id}-password`}
            label="Current password"
            type="password"
            autoComplete="current-password"
            value={form.currentPassword}
            onChange={(e) => setForm({ ...form, currentPassword: e.target.value })}
            error={state.errors.currentPassword}
          />
          <div className="kform__actions">
            <button type="submit" className="btn btn--primary btn--sm" disabled={state.busy}>
              Text me a code
            </button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setStep('view')}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {step === 'code' && (
        <form className="kaccount__part" onSubmit={confirm} noValidate aria-labelledby={`${id}-heading`}>
          <Field
            id={`${id}-code`}
            label="Code from the SMS"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={form.code}
            onChange={(e) => setForm({ ...form, code: e.target.value })}
            error={state.errors.code}
          />
          <div className="kform__actions">
            <button type="submit" className="btn btn--primary btn--sm" disabled={state.busy}>
              Verify number
            </button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setStep('enter')}>
              Send a new code
            </button>
          </div>
        </form>
      )}
      <Feedback state={state} />
    </div>
  );
}

function SignOutEverywhere() {
  const [confirming, setConfirming] = useState(false);
  const [state, setState] = useState(idle);

  function signOut() {
    void run(setState, async () => {
      await api('POST', '/api/account/sessions/revoke');
      window.location.assign('/app/login');
      return 'Signed out everywhere.';
    });
  }

  return (
    <div className="kaccount__part">
      <h4>Sign out everywhere</h4>
      <p className="text-sm muted">Signs out every phone and computer that is signed in to this account, including this one.</p>
      <div className="kform__actions">
        {confirming ? (
          <>
            <button type="button" className="btn btn--secondary btn--sm kbtn--danger" onClick={signOut} disabled={state.busy}>
              Yes, sign out everywhere
            </button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => setConfirming(true)}>
            Sign out everywhere
          </button>
        )}
      </div>
      <Feedback state={state} />
    </div>
  );
}
