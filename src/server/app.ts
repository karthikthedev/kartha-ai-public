import { acceptInvite, checkInvite } from './account/invites.ts';
import { forgotEmail, forgotPassword, recoveryOptions, resetPassword, verifyEmailLookup } from './account/recovery.ts';
import { changePassword, confirmPhoneVerification, removePhone, signOutEverywhere, startPhoneVerification } from './account/settings.ts';
import {
  adminSession,
  clinicActivity,
  createClinic,
  deactivateClinic,
  getClinic,
  inviteOwner,
  listClinics,
  reactivateClinic,
  setBookingSms,
  updateClinic,
  withdrawInvite,
} from './admin.ts';
import { login, logout, signup } from './auth.ts';
import { exotelStep } from './booking/exotel.ts';
import { missingSmsMigration } from './booking/sms-log.ts';
import { smsStatusCallback } from './booking/sms-status.ts';
import { englishVoice, menuLanguages, voiceAudio, voiceCheck } from './booking/voice.ts';
import { createBusiness, me, updateBusiness } from './business.ts';
import { conversationHistory, publicBusiness, sendMessage } from './chat.ts';
import { CLINIC_ROUTES } from './clinic.ts';
import type { AppDeps, RequestContext } from './context.ts';
import { assistantPrompt, getConversation, listConversations, listLeads, updateConversation, updateLead } from './dashboard.ts';
import { assertSameOrigin, errorResponse, HttpError, json, Router } from './http.ts';
import { createKnowledge, deleteKnowledge, listKnowledge, updateKnowledge } from './knowledge.ts';
import { loggableError } from './log.ts';
import { forAdmin, forClinic } from './scope.ts';
import { randomToken } from './security.ts';

export type RequestMeta = {
  clientIp?: string;
  /** Netlify's context.waitUntil: keeps the function alive for work that finishes after the response. */
  waitUntil?: (promise: Promise<unknown>) => void;
};
export type ApiHandler = (req: Request, meta?: RequestMeta) => Promise<Response>;

async function health(ctx: RequestContext): Promise<Response> {
  let database: 'ok' | 'error' = 'ok';
  try {
    await ctx.deps.db.query('SELECT 1');
  } catch {
    database = 'error';
  }
  const { ai, notify, booking } = ctx.deps.config;
  const live = ai.mode === 'claude' || ai.mode === 'gemini' || ai.mode === 'kie';
  // Names of settings only, never values.
  const status = { mode: ai.mode, provider: ai.provider, model: live ? ai.model : null, ...(ai.missing ? { missing: ai.missing } : {}) };
  const channel = (configured: boolean, missing: string[]) => (configured ? { configured } : { configured, missing });
  // Once booking SMS is set up (or switched on), say so if this database lacks the table every booking SMS is
  // recorded in, or its columns for waiting until the call ends, so it is migrated before booking SMS goes on.
  // A check that fails says nothing.
  const smsProblems = [...notify.problems.bookingSms];
  if (database === 'ok' && (notify.bookingSmsConfigured || notify.bookingSmsEnabled)) {
    const missing = await missingSmsMigration(ctx.deps).catch(() => null);
    if (missing) smsProblems.push(missing);
  }
  const notifyStatus = {
    email: channel(Boolean(notify.email), notify.missing.email),
    sms: channel(Boolean(notify.sms), notify.missing.sms),
    // Booking SMS goes out only when it is both enabled (the switch) and configured (every setting valid).
    bookingSms: {
      enabled: notify.bookingSmsEnabled,
      // Only the offline mock is named: it sends nothing. With it, also how a call's end is learned
      // (callStatus: the offline stand-in, or Exotel's real Call Details for a local test call).
      ...(notify.bookingSms?.provider === 'mock' ? { provider: 'mock', callStatus: notify.bookingSms.callStatus } : {}),
      ...channel(notify.bookingSmsConfigured, notify.missing.bookingSms),
      ...(smsProblems.length ? { problems: smsProblems } : {}),
    },
  };
  const bookingStatus = {
    keypadMenu: channel(Boolean(booking.exotelWebhookSecret), booking.exotelWebhookSecret ? [] : ['EXOTEL_WEBHOOK_SECRET']),
    // Google's voices for every prompt. `languages` is what the greeting offers right now, `english` the
    // English voice as used (names and numbers only); without Google, English is Exotel's text-to-speech.
    voice: {
      ...channel(Boolean(booking.voice && ctx.deps.speech), booking.voiceMissing),
      languages: menuLanguages(ctx.deps),
      ...(booking.voice ? { english: englishVoice(booking.voice) } : {}),
    },
  };
  return json({ ok: database === 'ok', database, ai: status, notify: notifyStatus, booking: bookingStatus }, { status: database === 'ok' ? 200 : 503 });
}

export function createRouter() {
  const router = new Router<RequestContext>()
    .add('GET', '/api/health', health)
    .add('POST', '/api/auth/signup', signup)
    .add('POST', '/api/auth/login', login)
    .add('POST', '/api/auth/logout', logout)
    .add('GET', '/api/auth/me', me)
    // Account recovery (public) and the signed-in owner's own account
    .add('GET', '/api/auth/recovery', recoveryOptions)
    .add('POST', '/api/auth/password/forgot', forgotPassword)
    .add('POST', '/api/auth/password/reset', resetPassword)
    .add('POST', '/api/auth/email/forgot', forgotEmail)
    .add('POST', '/api/auth/email/verify', verifyEmailLookup)
    // A clinic owner's invitation link (created in the admin dashboard)
    .add('POST', '/api/auth/invite/check', checkInvite)
    .add('POST', '/api/auth/invite/accept', acceptInvite)
    .add('POST', '/api/account/password', changePassword)
    .add('POST', '/api/account/sessions/revoke', signOutEverywhere)
    .add('POST', '/api/account/phone', startPhoneVerification)
    .add('POST', '/api/account/phone/verify', confirmPhoneVerification)
    .add('POST', '/api/account/phone/remove', removePhone)
    .add('POST', '/api/business', createBusiness)
    .add('PATCH', '/api/business', updateBusiness)
    // The web chat's information, enquiries and conversations. The dashboard no longer shows them, but
    // the data and the public chat remain.
    .add('GET', '/api/knowledge', listKnowledge)
    .add('POST', '/api/knowledge', createKnowledge)
    .add('PATCH', '/api/knowledge/:id', updateKnowledge)
    .add('DELETE', '/api/knowledge/:id', deleteKnowledge)
    .add('GET', '/api/assistant/prompt', assistantPrompt)
    .add('GET', '/api/leads', listLeads)
    .add('PATCH', '/api/leads/:id', updateLead)
    .add('GET', '/api/conversations', listConversations)
    .add('GET', '/api/conversations/:id', getConversation)
    .add('PATCH', '/api/conversations/:id', updateConversation)
    // Public (customer-facing) chat endpoints
    .add('GET', '/api/public/business', publicBusiness)
    .add('POST', '/api/public/chat', sendMessage)
    .add('POST', '/api/public/chat/history', conversationHistory)
    // Phone keypad booking: Exotel's call flow requests one step per URL during a call
    .add('GET', '/api/exotel/:secret/:step', exotelStep)
    // Exotel's delivery report for one SMS (StatusCallback): each SMS has its own signed URL
    .add('POST', '/api/sms/status/:id/:signature', smsStatusCallback)
    // The Kannada and Hindi audio those steps answer with, fetched by Exotel (public; unguessable keys)
    .add('GET', '/api/voice/:file', voiceAudio)
    .add('HEAD', '/api/voice/:file', voiceAudio)
    // Kartha's admin dashboard: only signed-in admins (requireAdmin) on every route
    .add('GET', '/api/admin/session', adminSession)
    .add('GET', '/api/admin/clinics', listClinics)
    .add('POST', '/api/admin/clinics', createClinic)
    .add('GET', '/api/admin/clinics/:businessId', forAdmin(getClinic))
    .add('PATCH', '/api/admin/clinics/:businessId', forAdmin(updateClinic))
    .add('POST', '/api/admin/clinics/:businessId/deactivate', forAdmin(deactivateClinic))
    .add('POST', '/api/admin/clinics/:businessId/reactivate', forAdmin(reactivateClinic))
    .add('PUT', '/api/admin/clinics/:businessId/booking-sms', forAdmin(setBookingSms))
    .add('POST', '/api/admin/clinics/:businessId/invites', forAdmin(inviteOwner))
    .add('POST', '/api/admin/clinics/:businessId/invites/:inviteId/revoke', forAdmin(withdrawInvite))
    .add('GET', '/api/admin/clinics/:businessId/activity', forAdmin(clinicActivity))
    .add('POST', '/api/admin/clinics/:businessId/voice-check', forAdmin(voiceCheck));
  // The clinic dashboard: each route serves the signed-in clinic at /api/…, and the same handler serves
  // an admin acting on a chosen clinic at /api/admin/clinics/:businessId/…
  for (const [method, path, handler] of CLINIC_ROUTES) {
    router.add(method, `/api${path}`, forClinic(handler));
    router.add(method, `/api/admin/clinics/:businessId${path}`, forAdmin(handler));
  }
  return router;
}

/** Builds the API request handler around a set of dependencies (real ones in production, test ones in tests). */
export function createApp(deps: AppDeps, router = createRouter()): ApiHandler {
  return async (req, meta = {}) => {
    const url = new URL(req.url);
    const requestId = randomToken(6);
    const defer = (task: () => Promise<void>) => {
      if (deps.defer) return deps.defer(task);
      // Starts on a later tick, after the response is built. In a long-running process (npm run dev)
      // the promise simply finishes; on Netlify, waitUntil keeps the function alive until it does.
      const run = new Promise<void>((resolve) => setImmediate(resolve))
        .then(task)
        .catch((error) => console.error(`[api] ${requestId} background work failed: ${loggableError(error, { frames: 8 })}`));
      meta.waitUntil?.(run);
    };
    const ctx: RequestContext = { req, url, deps, clientIp: meta.clientIp || '0.0.0.0', requestId, defer };
    try {
      assertSameOrigin(req);
      const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
      const match = router.match(req.method, path);
      if (!match) throw new HttpError(404, 'not_found', 'Not found.');
      if (match === 'method_not_allowed') throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      return await match.handler(ctx, match.params);
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error);
      // The Exotel URLs carry a secret in the path, and SMS report URLs a signature; neither goes into logs.
      const path = url.pathname.replace(/^\/api\/exotel\/[^/]+/, '/api/exotel/[secret]').replace(/^(\/api\/sms\/status\/[^/]+)\/[^/]+/, '$1/[signature]');
      // The error goes in as loggableError shows it: a database error's detail can quote a row (a phone number).
      console.error(`[api] ${requestId} ${req.method} ${path} failed: ${loggableError(error, { frames: 8 })}`);
      return errorResponse(new HttpError(500, 'server_error', `Something went wrong on our side. Please try again (ref ${requestId}).`));
    }
  };
}

/** Used when the environment is incomplete: explains what is missing on /api/health, 503 elsewhere. */
export function createUnconfiguredApp(problems: string[]): ApiHandler {
  return async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/api/health') return json({ ok: false, problems }, { status: 503 });
    return errorResponse(new HttpError(503, 'not_configured', 'Kartha is not fully set up yet. Please try again later.'));
  };
}
