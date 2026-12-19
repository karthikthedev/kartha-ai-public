import { useCallback, useEffect, useId, useRef, useState, type SyntheticEvent, type KeyboardEvent } from 'react';
import { api, ApiError } from '../app/api';
import { limits } from '../../shared/domain';
import './chat.css';

/**
 * The customer chat (live AI receptionist). Used full-page at /chat?b=<key> and, in `preview` mode,
 * inside the owner dashboard's "Test chat" tab. All replies come from the Kartha API.
 */

type PublicBusiness = { name: string; greeting: string | null; chatEnabled: boolean; ownerPreview: boolean; aiMode: string };
type ChatMessage = { id: string; from: 'customer' | 'assistant'; text: string; notice?: boolean };
type StoredRef = { conversationId: string; visitorToken: string };
type SendResponse = {
  conversationId: string;
  visitorToken?: string;
  reply: { text: string; kind: 'assistant' | 'notice' };
  leadSaved: boolean;
  handoffRequested: boolean;
};

const storageKey = (businessKey: string, preview: boolean) => `kartha-chat:${preview ? 'preview:' : ''}${businessKey}`;

function readRef(key: string): StoredRef | null {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as StoredRef) : null;
    return parsed?.conversationId && parsed.visitorToken ? parsed : null;
  } catch {
    return null;
  }
}

function writeRef(key: string, ref: StoredRef | null) {
  try {
    if (ref) localStorage.setItem(key, JSON.stringify(ref));
    else localStorage.removeItem(key);
  } catch {
    /* Storage blocked (private mode): the chat still works, it just won't survive a reload. */
  }
}

let localId = 0;
const nextId = () => `m${++localId}`;

export default function ChatWidget({ businessKey: keyProp, mode = 'page' }: { businessKey?: string; mode?: 'page' | 'preview' }) {
  const [businessKey, setBusinessKey] = useState(keyProp ?? '');
  const [business, setBusiness] = useState<PublicBusiness | null>(null);
  const [loadError, setLoadError] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [ref, setRef] = useState<StoredRef | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const inputId = useId();
  const noticeId = useId();
  const preview = mode === 'preview';

  // Resolve the business key from the URL on the full-page chat.
  useEffect(() => {
    if (keyProp) return;
    const key = new URLSearchParams(window.location.search).get('b') ?? '';
    if (!key) setLoadError('This chat link is incomplete. Please use the link the business shared with you.');
    setBusinessKey(key);
  }, [keyProp]);

  // Load the business, then any earlier conversation from this browser.
  useEffect(() => {
    if (!businessKey) return;
    let cancelled = false;
    (async () => {
      try {
        const { business: info } = await api<{ business: PublicBusiness }>('GET', `/api/public/business?key=${encodeURIComponent(businessKey)}`);
        if (cancelled) return;
        setBusiness(info);
        const saved = readRef(storageKey(businessKey, preview));
        if (!saved) return;
        try {
          const history = await api<{ messages: { from: 'customer' | 'assistant'; text: string }[] }>('POST', '/api/public/chat/history', { businessKey, ...saved });
          if (cancelled) return;
          setRef(saved);
          setMessages(history.messages.map((m) => ({ id: nextId(), from: m.from, text: m.text })));
        } catch {
          writeRef(storageKey(businessKey, preview), null);
        }
      } catch (e) {
        if (!cancelled) setLoadError(e instanceof ApiError && e.status === 404 ? 'This chat link is not valid.' : 'The chat could not be loaded. Please try again later.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessKey, preview]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, sending]);

  const startNew = useCallback(() => {
    writeRef(storageKey(businessKey, preview), null);
    setRef(null);
    setMessages([]);
    setError('');
    setStatus('');
    inputRef.current?.focus();
  }, [businessKey, preview]);

  async function send(event?: SyntheticEvent) {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || sending || !business) return;
    setError('');
    setStatus('');
    setSending(true);
    setDraft('');
    setMessages((m) => [...m, { id: nextId(), from: 'customer', text }]);
    try {
      const res = await api<SendResponse>('POST', '/api/public/chat', { businessKey, ...(ref ?? {}), message: text });
      const nextRef = ref ?? (res.visitorToken ? { conversationId: res.conversationId, visitorToken: res.visitorToken } : null);
      if (nextRef && !ref) {
        setRef(nextRef);
        writeRef(storageKey(businessKey, preview), nextRef);
      }
      setMessages((m) => [...m, { id: nextId(), from: 'assistant', text: res.reply.text, notice: res.reply.kind === 'notice' }]);
      if (res.handoffRequested) setStatus('A member of the team has been asked to follow up with you.');
      else if (res.leadSaved) setStatus('Your details have been shared with the team.');
    } catch (e) {
      const apiError = e instanceof ApiError ? e : null;
      if (apiError?.code === 'conversation_not_found') {
        writeRef(storageKey(businessKey, preview), null);
        setRef(null);
      }
      setError(apiError?.message ?? 'Your message could not be sent. Please try again.');
      // Give the text back so it can be resent.
      setMessages((m) => m.slice(0, -1));
      setDraft(text);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  if (loadError) {
    return (
      <div className={`kchat kchat--${mode}`}>
        <p className="kchat__state" role="alert">
          {loadError}
        </p>
      </div>
    );
  }
  if (!business) {
    return (
      <div className={`kchat kchat--${mode}`}>
        <p className="kchat__state" role="status">
          Loading chat…
        </p>
      </div>
    );
  }
  const unavailable = !business.chatEnabled && !business.ownerPreview;
  const greeting = business.greeting || `Hello! I'm the virtual assistant for ${business.name}. How can I help you today?`;

  return (
    <div className={`kchat kchat--${mode}`}>
      <div className="kchat__head">
        <span className="kchat__avatar" aria-hidden="true">
          {business.name.slice(0, 1).toUpperCase()}
        </span>
        <div className="kchat__who">
          <h2 className="kchat__name">{business.name}</h2>
          <p className="kchat__role">Virtual assistant · AI</p>
        </div>
        {(messages.length > 0 || ref) && (
          <button type="button" className="kchat__new" onClick={startNew}>
            New chat
          </button>
        )}
      </div>

      {business.aiMode === 'mock' && <p className="kchat__banner kchat__banner--mock">Test mode: replies are canned for local testing. No AI is used.</p>}
      {business.ownerPreview && (
        <p className="kchat__banner">
          {business.chatEnabled ? 'You are signed in as the owner: chats you start here are marked as tests.' : 'Owner preview: your public chat link is switched off, so only you can use this chat.'}
        </p>
      )}

      <div className="kchat__log" ref={logRef} role="log" aria-live="polite" aria-label={`Conversation with ${business.name}`}>
        <div className="kchat__msg kchat__msg--assistant">{greeting}</div>
        {messages.map((m) => (
          <div key={m.id} className={`kchat__msg kchat__msg--${m.from}${m.notice ? ' kchat__msg--notice' : ''}`}>
            <span className="visually-hidden">{m.from === 'customer' ? 'You: ' : `${business.name}: `}</span>
            {m.text}
          </div>
        ))}
        {sending && (
          <div className="kchat__typing" aria-label="The assistant is replying">
            <span />
            <span />
            <span />
          </div>
        )}
      </div>

      {status && (
        <p className="kchat__status" role="status">
          {status}
        </p>
      )}
      {error && (
        <p className="kchat__error" role="alert">
          {error}
        </p>
      )}

      {unavailable ? (
        <p className="kchat__state">{business.name} hasn't switched on chat yet. Please contact the business directly.</p>
      ) : (
        <form className="kchat__form" onSubmit={send}>
          <label htmlFor={inputId} className="visually-hidden">
            Your message
          </label>
          <textarea
            id={inputId}
            ref={inputRef}
            className="kchat__input"
            rows={1}
            maxLength={limits.customerMessageChars}
            placeholder="Type your message…"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            aria-describedby={noticeId}
            disabled={sending}
          />
          <button type="submit" className="btn btn--primary kchat__send" disabled={sending || !draft.trim()}>
            Send
          </button>
        </form>
      )}
      <p id={noticeId} className="kchat__notice">
        You're chatting with an AI assistant for {business.name}. Messages are saved and shared with the business so they can help you. Please don't share card,
        bank or Aadhaar details.
      </p>
    </div>
  );
}
