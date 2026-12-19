import type { NotifyConfig } from '../config.ts';
import { createCallStatusChecker, type CallStatusChecker } from './calls.ts';
import { createResendSender, type EmailSender } from './email.ts';
import { createBookingSmsSender, createExotelSender, type BookingSmsSender, type SmsSender } from './sms.ts';

export type { Accepted } from './types.ts';
export type { BookingSmsSender, CallStatusChecker, EmailSender, SmsSender };

/**
 * The channels that are configured; null means the features that need it are switched off. `callStatus`
 * tells whether a caller's call has ended (Exotel's Call Details): a booking confirmation waits for it,
 * so it is set up whenever booking SMS is.
 */
export type Notifier = { email: EmailSender | null; sms: SmsSender | null; bookingSms: BookingSmsSender | null; callStatus: CallStatusChecker | null };

/** `send` replaces the network (tests only). */
export function createNotifier(config: NotifyConfig, send: typeof fetch = globalThis.fetch): Notifier {
  return {
    email: config.email ? createResendSender(config.email, send) : null,
    sms: config.sms ? createExotelSender(config.sms, send) : null,
    bookingSms: config.bookingSms ? createBookingSmsSender(config.bookingSms, send) : null,
    callStatus: config.bookingSms ? createCallStatusChecker(config.bookingSms, send) : null,
  };
}
