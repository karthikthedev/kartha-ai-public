/**
 * A scripted stand-in for the Claude Messages API, plugged into the real Anthropic SDK via `fetch`.
 * Tests queue the responses Claude should give and then inspect the exact requests the app sent.
 */

export type RecordedRequest = { url: string; headers: Headers; body: Record<string, any> };
type Responder = (body: Record<string, any>) => Response | Record<string, unknown>;

let seq = 0;

export class FakeClaude {
  readonly requests: RecordedRequest[] = [];
  private queue: Responder[] = [];

  /** Queues one response (an API message object, or a raw Response for errors). */
  reply(responder: Responder | Record<string, unknown> | Response): this {
    this.queue.push(typeof responder === 'function' ? responder : () => responder);
    return this;
  }

  get last(): RecordedRequest {
    const request = this.requests.at(-1);
    if (!request) throw new Error('No request was sent to the fake Claude API');
    return request;
  }

  get pending(): number {
    return this.queue.length;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(String(init?.body ?? '{}'));
    this.requests.push({ url, headers: new Headers(init?.headers), body });
    const next = this.queue.shift();
    if (!next) throw new Error(`Unexpected Claude API request #${this.requests.length} (no scripted response left)`);
    const out = next(body);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json', 'request-id': `req_${++seq}` } });
  };
}

// ---------- Response builders (shapes follow the Messages API) ----------

type Block = Record<string, unknown>;

export function message(content: Block[], stopReason: string, extra: Record<string, unknown> = {}) {
  return {
    id: `msg_test_${++seq}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1200, output_tokens: 80, cache_creation_input_tokens: 0, cache_read_input_tokens: 1100 },
    ...extra,
  };
}

/** A thinking block as returned under the default display ("omitted"): empty text plus a signature. */
export const thinking = (signature: string): Block => ({ type: 'thinking', thinking: '', signature });
export const text = (t: string): Block => ({ type: 'text', text: t, citations: null });
export const toolUse = (id: string, name: string, input: Record<string, unknown>): Block => ({ type: 'tool_use', id, name, input });

export const textReply = (t: string, signature = `sig_${++seq}`) => message([thinking(signature), text(t)], 'end_turn');
export const toolReply = (calls: { id: string; name: string; input: Record<string, unknown> }[], signature = `sig_${++seq}`) =>
  message([thinking(signature), ...calls.map((c) => toolUse(c.id, c.name, c.input))], 'tool_use');

export const refusal = () =>
  message([], 'refusal', { stop_details: { type: 'refusal', category: 'cyber', explanation: 'Declined by a safety classifier.' } });

export const apiError = (status: number) =>
  new Response(JSON.stringify({ type: 'error', error: { type: status === 529 ? 'overloaded_error' : 'api_error', message: 'Internal server error' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
