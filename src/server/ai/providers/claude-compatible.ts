/**
 * Request handling shared by the two Claude routes: Anthropic's API directly (AI_PROVIDER=anthropic)
 * and KIE.ai's Anthropic-compatible endpoint (AI_PROVIDER=kie).
 *
 * - Turns that Gemini produced carry Kartha's replay fields (`_kartha_*`, see providers/gemini.ts).
 *   They are removed before a request leaves for a Claude endpoint, so a conversation can continue
 *   after the provider is switched. Requests without them are sent exactly as the SDK built them.
 * - KIE.ai documents that its errors can arrive as HTTP 200 with a body of {"code": <int>, "msg": "..."}.
 *   With `kieErrors`, such a body becomes a real HTTP error, so the SDK raises it and the turn sends
 *   its safe notice instead of treating it as a reply.
 */
import { errorResponse } from './gemini.ts';

export function stripKarthaFields(body: string): string {
  const parsed = JSON.parse(body) as { messages?: { content?: unknown }[] };
  for (const message of parsed.messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      for (const key of Object.keys(block)) if (key.startsWith('_kartha_')) delete (block as Record<string, unknown>)[key];
    }
  }
  return JSON.stringify(parsed);
}

export function claudeCompatibleFetch(send: typeof fetch, { kieErrors = false } = {}): typeof fetch {
  return async (input, init) => {
    const outgoing = typeof init?.body === 'string' && init.body.includes('"_kartha_') ? { ...init, body: stripKarthaFields(init.body) } : init;
    const response = await send(input, outgoing);
    if (!kieErrors || response.status !== 200 || !(response.headers.get('content-type') ?? '').includes('json')) return response;

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return errorResponse(502, 'KIE.ai returned a response that is not JSON.');
    }
    const envelope = parsed as { type?: unknown; code?: unknown; msg?: unknown };
    if (envelope && typeof envelope === 'object' && envelope.type === undefined && typeof envelope.code === 'number') {
      const status = envelope.code >= 400 && envelope.code <= 599 ? envelope.code : 502;
      return errorResponse(status, `KIE.ai error ${envelope.code}${envelope.msg ? `: ${String(envelope.msg)}` : ''}`);
    }
    const headers = new Headers({ 'content-type': 'application/json' });
    const requestId = response.headers.get('request-id');
    if (requestId) headers.set('request-id', requestId);
    return new Response(text, { status: 200, headers });
  };
}
