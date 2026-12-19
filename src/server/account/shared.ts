import { z } from 'zod';
import type { RequestContext } from '../context.ts';
import { normaliseIndianMobile } from '../phone.ts';
import { OTP_FORMAT } from './otp.ts';

export const TOO_MANY_REQUESTS = 'Too many requests. Please wait a while and try again.';

/** An Indian mobile number, normalised to E.164. */
export const mobileSchema = z
  .string()
  .trim()
  .max(30)
  .transform((value, ctx) => {
    const phone = normaliseIndianMobile(value);
    if (!phone) {
      ctx.addIssue({ code: 'custom', message: 'Enter an Indian mobile number, for example 98450 12345.' });
      return z.NEVER;
    }
    return phone;
  });

export const codeSchema = z.string().trim().regex(OTP_FORMAT, 'Enter the 6-digit code from the SMS.');

/**
 * Sends an account notice (password changed, number added…) after the response, if email is
 * configured. Best effort: a slow or failing provider never delays the answer or undoes the change,
 * a refusal is logged, and nothing tells the user the notice was sent.
 */
export function sendAccountEmail(ctx: RequestContext, to: string, message: { subject: string; text: string }): void {
  const sender = ctx.deps.notify.email;
  if (!sender) return;
  ctx.defer(async () => {
    const accepted = await sender.send({ to, ...message });
    if (!accepted.ok) console.error(`[account] ${ctx.requestId} an account email was not accepted by the provider (${accepted.reason})`);
  });
}
