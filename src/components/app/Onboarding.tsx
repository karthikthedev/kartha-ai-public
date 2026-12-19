import { useId, useState, type SyntheticEvent } from 'react';
import { BUSINESS_CATEGORIES, businessCategoryLabels } from '../../shared/domain';
import { api, ApiError, type Business } from './api';

/** First-run setup: create the owner's business. */
export default function Onboarding({ userName, onDone, onSignOut }: { userName: string; onDone: (b: Business) => void; onSignOut: () => void }) {
  const [name, setName] = useState('');
  const [category, setCategory] = useState('');
  const [city, setCity] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const id = useId();

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    setMessage('');
    try {
      const { business } = await api<{ business: Business }>('POST', '/api/business', { name, category, city });
      onDone(business);
    } catch (e) {
      setBusy(false);
      if (e instanceof ApiError) {
        setErrors(e.fields);
        setMessage(e.message);
      }
    }
  }

  return (
    <div className="kapp kapp--narrow">
      <p className="eyebrow">Welcome, {userName}</p>
      <h2 className="kapp__title">Tell us about your business</h2>
      <p className="muted">This sets up your Kartha dashboard, where you add your doctors and manage their calendars. You can change these details later.</p>
      <form className="kform" onSubmit={submit} noValidate>
        <div className="kfield">
          <label htmlFor={`${id}-name`}>Business name</label>
          <input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} aria-invalid={errors.name ? true : undefined} />
          {errors.name && <p className="kfield__error">{errors.name}</p>}
        </div>
        <div className="kfield">
          <label htmlFor={`${id}-category`}>Type of business</label>
          <select id={`${id}-category`} value={category} onChange={(e) => setCategory(e.target.value)} required aria-invalid={errors.category ? true : undefined}>
            <option value="">Choose…</option>
            {BUSINESS_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {businessCategoryLabels[c]}
              </option>
            ))}
          </select>
          {errors.category && <p className="kfield__error">{errors.category}</p>}
        </div>
        <div className="kfield">
          <label htmlFor={`${id}-city`}>City (optional)</label>
          <input id={`${id}-city`} value={city} onChange={(e) => setCity(e.target.value)} maxLength={80} autoComplete="address-level2" />
        </div>
        {message && (
          <p className="kform__message" role="alert">
            {message}
          </p>
        )}
        <div className="kform__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? 'Setting up…' : 'Continue'}
          </button>
          <button type="button" className="btn btn--secondary" onClick={onSignOut}>
            Sign out
          </button>
        </div>
      </form>
    </div>
  );
}
