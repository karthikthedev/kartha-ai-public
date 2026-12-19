/**
 * A scripted stand-in for the Gemini generateContent API, used as the network behind the Gemini adapter.
 * Tests queue the responses Gemini should give and inspect the exact requests the adapter sent.
 */

export type RecordedGeminiRequest = { url: string; headers: Headers; body: Record<string, any>; raw: string };
type Responder = (body: Record<string, any>, init: RequestInit | undefined) => Response | Record<string, unknown> | Promise<Response>;

export class FakeGemini {
  readonly requests: RecordedGeminiRequest[] = [];
  private queue: Responder[] = [];

  reply(responder: Responder | Record<string, unknown> | Response): this {
    this.queue.push(typeof responder === 'function' ? responder : () => (responder instanceof Response ? responder.clone() : responder));
    return this;
  }

  get last(): RecordedGeminiRequest {
    const request = this.requests.at(-1);
    if (!request) throw new Error('No request was sent to the fake Gemini API');
    return request;
  }

  get pending(): number {
    return this.queue.length;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const raw = String(init?.body ?? '');
    const body = JSON.parse(raw || '{}');
    this.requests.push({ url, headers: new Headers(init?.headers), body, raw });
    const next = this.queue.shift();
    if (!next) throw new Error(`Unexpected Gemini request #${this.requests.length} (no scripted response left)`);
    const out = await next(body, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

// ---------- Response builders (shapes follow https://ai.google.dev/api/generate-content) ----------

type Part = Record<string, unknown>;

export function geminiResponse(parts: Part[], finishReason = 'STOP', extra: Record<string, unknown> = {}) {
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason, index: 0 }],
    usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 20, thoughtsTokenCount: 35, totalTokenCount: 955 },
    modelVersion: 'gemini-3.8-flash',
    responseId: `resp_${Math.random().toString(36).slice(2, 10)}`,
    ...extra,
  };
}

export const geminiText = (text: string, signature?: string) => geminiResponse([{ text, ...(signature ? { thoughtSignature: signature } : {}) }]);

export const geminiCalls = (calls: { id?: string; name: string; args: Record<string, unknown> }[], signature?: string) =>
  geminiResponse(calls.map((c, i) => ({ functionCall: { ...(c.id ? { id: c.id } : {}), name: c.name, args: c.args }, ...(i === 0 && signature ? { thoughtSignature: signature } : {}) })));

export const geminiHttpError = (status: number, message: string, reason?: string, headers: Record<string, string> = {}) =>
  new Response(
    JSON.stringify({ error: { code: status, message, status: 'ERROR', ...(reason ? { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }] } : {}) } }),
    { status, headers: { 'content-type': 'application/json', ...headers } },
  );
