import { createAnthropicClient } from './ai/client.ts';
import { createApp, createUnconfiguredApp, type ApiHandler, type RequestMeta } from './app.ts';
import { scheduledRunBudget, scheduledSmsCheck, type ScheduledCheckResult } from './booking/confirm.ts';
import { loadConfig } from './config.ts';
import type { AppDeps } from './context.ts';
import { createDatabase } from './db/client.ts';
import { createNotifier } from './notify/index.ts';
import { createGoogleSpeech } from './speech/google.ts';

type Runtime = { ok: true; deps: AppDeps; app: ApiHandler } | { ok: false; app: ApiHandler };
let runtime: Runtime | undefined;

/** The app and its dependencies, built from environment variables once per function instance. */
function getRuntime(): Runtime {
  if (runtime) return runtime;
  const result = loadConfig();
  if (!result.ok) {
    console.error(`[api] configuration problems:\n- ${result.problems.join('\n- ')}`);
    return (runtime = { ok: false, app: createUnconfiguredApp(result.problems) });
  }
  const { config } = result;
  if (config.ai.missing) console.warn(`[api] The AI provider is ${config.ai.provider} but ${config.ai.missing} is not set; the chat assistant is unavailable.`);
  // How many variables each channel needs. Only a partly configured channel is worth a warning;
  // an unconfigured one is simply off.
  const needed: Record<string, number> = { email: 3, sms: 6, bookingSms: 8 };
  for (const [channel, names] of Object.entries(config.notify.missing)) {
    if (names.length && names.length < needed[channel]) console.warn(`[api] ${channel} is partly configured; missing: ${names.join(', ')}.`);
  }
  // Booking SMS problems never stop the app; they keep booking SMS off (names and rules only, never values).
  const { notify } = config;
  if (notify.problems.bookingSms.length) console.warn(`[api] booking SMS stays off; settings to fix:\n- ${notify.problems.bookingSms.join('\n- ')}`);
  if (notify.bookingSmsEnabled && !notify.bookingSms) console.warn('[api] BOOKING_SMS_ENABLED is true, but booking SMS is not fully set up, so no booking SMS is sent.');
  if (config.booking.voiceMissing.length === 1) console.warn(`[api] Kannada and Hindi voice is partly configured; missing: ${config.booking.voiceMissing[0]}.`);
  const deps: AppDeps = {
    config,
    db: createDatabase(config.databaseUrl, { maxConnections: config.databasePoolMax }),
    anthropic: createAnthropicClient(config.ai),
    notify: createNotifier(config.notify),
    speech: config.booking.voice ? createGoogleSpeech(config.booking.voice) : null,
    now: () => new Date(),
  };
  return (runtime = { ok: true, deps, app: createApp(deps) });
}

/** Production entry point: one /api/* request. */
export function handleApiRequest(req: Request, meta: RequestMeta): Promise<Response> {
  return getRuntime().app(req, meta);
}

/**
 * The scheduled check for booking SMS, with this function instance's settings
 * (netlify/functions/sms-reconcile.mts every minute; `npm run dev` runs it too). See scheduledSmsCheck in
 * booking/confirm.ts. `startedAt`: when the function call began (its first line), which its 30 seconds
 * count from.
 */
export async function runScheduledSmsCheck(startedAt: number = Date.now()): Promise<ScheduledCheckResult | 'not_configured'> {
  const current = getRuntime();
  return current.ok ? scheduledSmsCheck(current.deps, scheduledRunBudget(startedAt)) : 'not_configured';
}
