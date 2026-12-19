/**
 * Claude models this app supports, with the request features each one accepts.
 *
 * The IDs come from Anthropic's current model list (Claude Opus 5.5, Sonnet 5.5 and Haiku 5.5,
 * checked on 2026-10-10). Only these exact IDs are accepted in ANTHROPIC_MODEL, so a typo or an
 * unverified name fails at startup instead of at the first customer message. Run `npm run ai:check`
 * to confirm the configured model is available to your API key via the live Models API.
 */
export const SUPPORTED_MODELS = {
  'claude-opus-5-5': {
    label: 'Claude Opus 5.5',
    /** Accepts `fallbacks: "default"`: a safety-classifier decline is retried on another model server-side. */
    serverSideFallback: true,
  },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', serverSideFallback: true },
  // Claude Haiku 5.5 has no server-side fallback; a declined request stays declined.
  'claude-haiku-5-5': { label: 'Claude Haiku 5.5', serverSideFallback: false },
} as const;

export type SupportedModel = keyof typeof SUPPORTED_MODELS;
export const DEFAULT_MODEL: SupportedModel = 'claude-opus-5-5';

export function isSupportedModel(id: string): id is SupportedModel {
  return Object.hasOwn(SUPPORTED_MODELS, id);
}

/** Whether requests for this model may use Anthropic's server-side fallback (Claude models only). */
export function serverSideFallbackFor(model: string): boolean {
  return isSupportedModel(model) && SUPPORTED_MODELS[model].serverSideFallback;
}

/**
 * Google Gemini models for AI_PROVIDER=gemini (Gemini API, generateContent).
 *
 * Checked on 2026-10-11 against each model's page on ai.google.dev: all three are stable releases with
 * function calling, structured outputs and thinking (the "low" level, which the adapter uses).
 * Only these exact IDs are accepted in GEMINI_MODEL.
 */
export const SUPPORTED_GEMINI_MODELS = {
  'gemini-3.8-flash': { label: 'Gemini 3.8 Flash' },
  'gemini-3.6-flash': { label: 'Gemini 3.6 Flash' },
  'gemini-3.5-flash-lite': { label: 'Gemini 3.5 Flash-Lite' },
} as const;

export type SupportedGeminiModel = keyof typeof SUPPORTED_GEMINI_MODELS;
export const DEFAULT_GEMINI_MODEL: SupportedGeminiModel = 'gemini-3.8-flash';

export function isSupportedGeminiModel(id: string): id is SupportedGeminiModel {
  return Object.hasOwn(SUPPORTED_GEMINI_MODELS, id);
}

/** Thinking is always on for these models; effort controls how much (and so latency and cost). */
export const EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];
/** Receptionist replies are short and latency-sensitive, so the default is the lowest level. */
export const DEFAULT_EFFORT: Effort = 'low';
