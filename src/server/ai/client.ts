import Anthropic from '@anthropic-ai/sdk';
import type { AppConfig } from '../config.ts';
import { mockFetch } from './mock.ts';
import { claudeCompatibleFetch } from './providers/claude-compatible.ts';
import { createGeminiFetch } from './providers/gemini.ts';

/** Netlify synchronous functions stop after 60 s, so keep each call well inside that. */
const CALL_TIMEOUT_MS = 30_000;

/** Anthropic's official API. Claude mode always uses it, whatever the environment says. */
export const ANTHROPIC_API_URL = 'https://api.anthropic.com';

/**
 * The AI client, created only on the server; API keys never reach the browser.
 *
 * Every provider is reached through the Anthropic SDK, so the tool loop, stored transcripts and tests
 * use one message format. For Gemini and the mock, a custom `fetch` translates or answers the requests.
 * Every option is passed explicitly: the SDK would otherwise read ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN
 * and ANTHROPIC_BASE_URL from the environment and could send the Anthropic key to another provider.
 *
 * Returns null when the selected provider has no key, so chat can explain that instead of failing.
 * `options.fetch` replaces the network (tests only).
 */
export function createAnthropicClient(ai: AppConfig['ai'], options: { fetch?: typeof fetch } = {}): Anthropic | null {
  const send = options.fetch ?? globalThis.fetch;
  switch (ai.mode) {
    case 'claude':
      // The official address is pinned, so an ANTHROPIC_BASE_URL in the environment can't send the key elsewhere.
      return new Anthropic({ apiKey: ai.apiKey, authToken: null, baseURL: ANTHROPIC_API_URL, fetch: claudeCompatibleFetch(send), timeout: CALL_TIMEOUT_MS, maxRetries: 1 });
    case 'kie':
      // KIE.ai authenticates with `Authorization: Bearer <key>` (authToken); no x-api-key header is sent.
      // No automatic retries: a retried timeout could be billed twice.
      return new Anthropic({ apiKey: null, authToken: ai.apiKey, baseURL: ai.baseUrl!, fetch: claudeCompatibleFetch(send, { kieErrors: true }), timeout: CALL_TIMEOUT_MS, maxRetries: 0 });
    case 'gemini':
      // The SDK's placeholder key and URL never leave this process: the adapter sends the Gemini key to Gemini.
      return new Anthropic({ apiKey: 'gemini', authToken: null, baseURL: 'https://gemini.adapter.invalid', fetch: createGeminiFetch({ apiKey: ai.apiKey!, fetch: send }), timeout: CALL_TIMEOUT_MS, maxRetries: 0 });
    case 'mock':
      // The mock never sends anything anywhere; the SDK just requires a key.
      return new Anthropic({ apiKey: 'mock', authToken: null, baseURL: 'https://mock.invalid', fetch: mockFetch, maxRetries: 0 });
    default:
      return null;
  }
}
