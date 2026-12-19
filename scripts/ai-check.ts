/**
 * Checks the AI provider configuration against the live API.
 *
 *   npm run ai:check             confirms the model is available to your key (free: a model lookup)
 *   npm run ai:check -- --live   also sends one tiny receptionist-style request (costs a fraction of a cent)
 *
 * Uses the same settings as the app (AI_PROVIDER and that provider's variables, from the environment
 * or .env). Never prints a key.
 */
import { existsSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { createAnthropicClient } from '../src/server/ai/client.ts';
import { serverSideFallbackFor } from '../src/server/ai/models.ts';
import { GEMINI_API_BASE } from '../src/server/ai/providers/gemini.ts';
import { RECEPTIONIST_TOOLS } from '../src/server/ai/tools.ts';
import { loadAiConfig, readEnv } from '../src/server/config.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const problems: string[] = [];
const ai = loadAiConfig(readEnv, problems);
if (problems.length) {
  console.error(`✗ ${problems.join('\n✗ ')}`);
  process.exit(1);
}
if (ai.mode === 'mock') {
  console.log('The AI provider is mock (canned offline replies, no API key): nothing to check.');
  process.exit(0);
}
if (ai.mode === 'not_configured') {
  console.error(`✗ The AI provider is ${ai.provider} but ${ai.missing} is not set (in the environment or .env).`);
  process.exit(1);
}

const label = { claude: 'Claude API', gemini: 'Gemini API', kie: 'KIE.ai' }[ai.mode];
const client = createAnthropicClient(ai)!;

try {
  // 1. Free check: is the model available to this key?
  if (ai.mode === 'gemini') {
    const res = await fetch(`${GEMINI_API_BASE}/models/${encodeURIComponent(ai.model)}`, { headers: { 'x-goog-api-key': ai.apiKey! } });
    const body = (await res.json().catch(() => ({}))) as { displayName?: string; supportedGenerationMethods?: string[]; error?: { message?: string } };
    if (!res.ok) {
      const hint = res.status === 400 || res.status === 403 ? ' Check GEMINI_API_KEY.' : res.status === 404 ? ` Model "${ai.model}" was not found.` : '';
      console.error(`✗ Gemini API error ${res.status}${body.error?.message ? `: ${body.error.message}` : ''}.${hint}`);
      process.exit(1);
    }
    if (!body.supportedGenerationMethods?.includes('generateContent')) {
      console.error(`✗ ${ai.model} does not list generateContent among its supported methods.`);
      process.exit(1);
    }
    console.log(`✓ ${ai.model} (${body.displayName ?? 'Gemini'}) is available to this API key and supports generateContent.`);
  } else if (ai.mode === 'kie') {
    // KIE.ai documents the model list (GET /anthropic/v1/models), not a single-model lookup.
    const ids: string[] = [];
    for await (const model of client.models.list()) ids.push(model.id);
    if (!ids.includes(ai.model)) {
      console.error(`✗ KIE.ai does not list ${ai.model}. Available: ${ids.join(', ') || '(none)'}.`);
      process.exit(1);
    }
    console.log(`✓ ${ai.model} is listed by KIE.ai for this API key.`);
  } else {
    const info = await client.models.retrieve(ai.model);
    console.log(`✓ ${info.id} (${info.display_name}) is available to this API key.`);
  }

  // 2. Optional paid check: one tiny request shaped like the receptionist's.
  if (process.argv.includes('--live')) {
    const started = Date.now();
    const fallback = serverSideFallbackFor(ai.model);
    const response = await client.beta.messages.create({
      model: ai.model,
      max_tokens: 2000,
      system: 'You are a receptionist for a demo clinic. Reply in one short sentence.',
      messages: [{ role: 'user', content: 'Hello, are you a person or an AI?' }],
      tools: RECEPTIONIST_TOOLS,
      tool_choice: { type: 'auto' },
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      output_config: { effort: ai.effort },
      betas: ['thinking-binding-controls-2026-08-01', ...(fallback ? (['server-side-fallback-2026-07-01'] as const) : [])],
      ...(fallback ? { fallbacks: 'default' as const } : {}),
    });
    const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' ');
    console.log(`✓ Live ${label} request succeeded in ${((Date.now() - started) / 1000).toFixed(1)} s (stop_reason: ${response.stop_reason}, served by ${response.model}).`);
    console.log(`  Reply: ${text || '(no text)'}`);
    console.log(`  Tokens: ${response.usage.input_tokens} in, ${response.usage.output_tokens} out.`);
  }
} catch (error) {
  if (error instanceof Anthropic.AuthenticationError) console.error(`✗ The ${label} key was rejected (401). Check your API key.`);
  else if (error instanceof Anthropic.NotFoundError) console.error(`✗ Model "${ai.model}" is not available to this key (404).`);
  else if (error instanceof Anthropic.PermissionDeniedError) console.error(`✗ This key is not allowed to use this model or feature (403).`);
  else if (error instanceof Anthropic.RateLimitError) console.error('✗ Rate limited (429). Try again shortly.');
  else if (error instanceof Anthropic.APIError) console.error(`✗ ${label} error ${error.status}: ${error.message}`);
  else console.error(`✗ Could not reach the ${label}:`, error instanceof Error ? error.message : error);
  process.exit(1);
}
