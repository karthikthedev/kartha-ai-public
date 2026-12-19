/**
 * What a provider said when asked to send. `ok: true` means it accepted the message for sending: it
 * is never proof that the email or SMS was delivered, and nothing may tell a user it was.
 * `reason` is a short machine code for logs; it never contains message content.
 */
export type Accepted =
  | { ok: true; id: string }
  /**
   * The provider certainly did not take the message: it refused it, or the request never reached it.
   * `retryable`: the request never reached the provider (no address, or the connection refused), so
   * sending again can't make a duplicate.
   */
  | { ok: false; reason: string; retryable?: true; uncertain?: never }
  /**
   * Kartha doesn't know whether the provider took the message: the answer never came (a timeout, a
   * connection lost mid-way), was a server error, a rate or throttle limit (429, 503) or a redirect, or
   * couldn't be read. It may have been sent, so it is never sent again, and nothing may say it wasn't
   * sent (Exotel's SMS only; email never sets it).
   */
  | { ok: false; reason: string; uncertain: true; retryable?: never };
