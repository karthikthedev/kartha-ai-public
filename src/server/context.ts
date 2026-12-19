import type Anthropic from '@anthropic-ai/sdk';
import type { AppConfig } from './config.ts';
import type { Database } from './db/client.ts';
import type { Notifier } from './notify/index.ts';
import type { Synthesizer } from './speech/google.ts';

/** Everything a request handler needs. Built once per function instance; replaced in tests. */
export type AppDeps = {
  db: Database;
  config: AppConfig;
  /** Claude API client (the real API, or the local mock). Null when AI isn't configured. */
  anthropic: Anthropic | null;
  /** Email (Resend) and SMS (Exotel) senders; null channels are not configured. */
  notify: Notifier;
  /** Google Cloud Text-to-Speech, for Kannada and Hindi on the keypad menu. Null when not configured. */
  speech: Synthesizer | null;
  now: () => Date;
  /**
   * Tests only: receives work deferred past the response (RequestContext.defer) instead of running it,
   * so a test can check what happened before the answer and then run the rest.
   */
  defer?: (task: () => Promise<void>) => void;
  /** Tests only: replaces the real wait (setTimeout) before an SMS is sent again in the same call. */
  sleep?: (ms: number) => Promise<void>;
};

export type RequestContext = {
  req: Request;
  url: URL;
  deps: AppDeps;
  /** Client IP as reported by Netlify. Only ever stored as a keyed hash. */
  clientIp: string;
  requestId: string;
  /**
   * Runs work after the response is sent (Netlify's waitUntil), so the answer's timing can't depend
   * on it: used for account lookups and email/SMS sends behind public recovery requests. Not durable:
   * if the function stops first, the work is lost and the owner simply asks again. Errors are logged.
   */
  defer: (task: () => Promise<void>) => void;
};
