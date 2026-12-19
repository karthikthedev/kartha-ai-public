import type { EmailConfig } from '../config.ts';
import type { Accepted } from './types.ts';

/** Resend's send-email endpoint (resend.com/docs/api-reference/emails/send-email). */
export const RESEND_API_URL = 'https://api.resend.com/emails';
const TIMEOUT_MS = 10_000;

export type EmailMessage = { to: string; subject: string; text: string };
export type EmailSender = { send(message: EmailMessage): Promise<Accepted> };

/**
 * Sends plain-text email through Resend. Never retries (a retry could send the same link twice).
 * `ok: true` means Resend accepted the message; it says nothing about delivery to the inbox.
 */
export function createResendSender(config: EmailConfig, send: typeof fetch = globalThis.fetch): EmailSender {
  return {
    async send(message) {
      let res: Response;
      try {
        res = await send(RESEND_API_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: config.from, to: [message.to], reply_to: config.replyTo, subject: message.subject, text: message.text }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        return { ok: false, reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network_error' };
      }
      const data = (await res.json().catch(() => null)) as { id?: unknown; name?: unknown } | null;
      if (!res.ok) return { ok: false, reason: `http_${res.status}${typeof data?.name === 'string' ? `_${data.name}` : ''}` };
      return typeof data?.id === 'string' ? { ok: true, id: data.id } : { ok: false, reason: 'no_message_id' };
    },
  };
}
