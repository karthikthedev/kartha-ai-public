/**
 * Google Gemini behind the Anthropic SDK (AI_PROVIDER=gemini).
 *
 * The receptionist speaks the Claude Messages format everywhere: the tool loop (ai/turn.ts), the stored
 * transcripts and the tests. Like the offline mock, this adapter is plugged into the Anthropic SDK as
 * its `fetch`: it translates each Messages request into one Gemini `generateContent` call and the
 * answer back into a Messages response, so nothing outside this file knows which provider answered.
 *
 * Gemini REST reference (checked 2026-10-11): https://ai.google.dev/api/generate-content
 * - POST {base}/models/{model}:generateContent, key in the `x-goog-api-key` header (never in the URL).
 * - Function declarations take `parametersJsonSchema`; calls come back as `functionCall` parts and are
 *   answered with `functionResponse` parts (matched by `id` when Gemini sends one).
 * - Gemini attaches thought signatures to parts; the docs require sending them back exactly as
 *   received. So each Gemini turn keeps its raw parts (on one of its blocks, under GEMINI_PARTS) and is
 *   replayed from them, not rebuilt.
 *
 * One request per call, plus at most one retry when Gemini turns the request away with 429 or 503 (see
 * "Overload retry" below). A timeout, a dropped connection or any other error is never retried: Gemini
 * may still be processing that request, so a retry could be billed twice.
 */

type Block = { type: string; [key: string]: unknown };
type RequestMessage = { role: 'user' | 'assistant'; content: string | Block[] };
type RequestBody = {
  model: string;
  max_tokens?: number;
  system?: string | { type: string; text: string }[];
  messages: RequestMessage[];
  tools?: { name: string; description?: string; input_schema?: unknown }[];
  output_config?: { format?: { type: string; schema?: unknown } };
};

type FunctionCall = { id?: string; name?: unknown; args?: unknown };
export type GeminiPart = { text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: FunctionCall; [key: string]: unknown };
type GeminiContent = { role: 'user' | 'model'; parts: GeminiPart[] };

export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** Receptionist replies are short and latency-sensitive, like ANTHROPIC_EFFORT=low for Claude. */
export const GEMINI_THINKING_LEVEL = 'LOW';
/** On one block of a Gemini turn (its first text block, else its first block): the model's parts exactly as received, for replay. */
export const GEMINI_PARTS = '_kartha_gemini_parts';
/** On each tool_use block from Gemini: the index of its functionCall part in GEMINI_PARTS. */
export const GEMINI_PART_INDEX = '_kartha_gemini_part';

/** Finish reasons where Gemini declined or blocked the reply: shown as the fixed "declined" notice. */
const DECLINED = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION']);

let counter = 0;
const newId = (prefix: string) => `${prefix}_gm_${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// ---------- Request: Claude Messages -> Gemini ----------

const isVisibleText = (p: GeminiPart) => typeof p.text === 'string' && !p.thought;
const visibleText = (parts: GeminiPart[]) =>
  parts
    .filter(isVisibleText)
    .map((p) => p.text)
    .join('');
const blockText = (blocks: Block[]) =>
  blocks
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text ?? ''))
    .join('');

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : '')).join('');
  return '';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Gemini documents nullable values as a type list ({"type": ["string", "null"]}); the receptionist's
 * tool schemas write them as anyOf [string, null]. Everything else is passed through unchanged.
 */
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) out[key] = toGeminiSchema(value);
  const anyOf = out.anyOf;
  if (Array.isArray(anyOf) && anyOf.length === 2 && anyOf.every((s) => s && typeof s === 'object' && Object.keys(s).length === 1 && typeof (s as { type?: unknown }).type === 'string')) {
    const types = anyOf.map((s) => (s as { type: string }).type);
    if (types.includes('null')) {
      delete out.anyOf;
      out.type = [types.find((t) => t !== 'null'), 'null'];
    }
  }
  return out;
}

type CallInfo = { name: string; callId?: string; native: boolean };

/** A model turn. Gemini's own turns replay from their raw parts; other providers' turns become text. */
function modelParts(blocks: Block[], calls: Map<string, CallInfo>): GeminiPart[] {
  const raw = blocks.find((b) => Array.isArray(b[GEMINI_PARTS]))?.[GEMINI_PARTS];
  const toolUses = blocks.filter((b) => b.type === 'tool_use');
  if (Array.isArray(raw)) {
    const parts = raw as GeminiPart[];
    const kept = new Set<number>();
    for (const b of toolUses) {
      const index = b[GEMINI_PART_INDEX];
      if (typeof index !== 'number') continue;
      kept.add(index);
      calls.set(String(b.id), { name: String(b.name), callId: parts[index]?.functionCall?.id, native: true });
    }
    // Function calls that were not kept (a reply cut off mid-call) have no result, so they are left out.
    let replay = parts.filter((p, i) => !p.functionCall || kept.has(i));
    const text = blockText(blocks);
    if (text !== visibleText(parts)) {
      // Kartha rewrote the reply after it arrived (ai/reply-check.ts): send the version the customer saw,
      // as plain text, since the original text parts (and any signature on them) no longer match it.
      const out: GeminiPart[] = [];
      let placed = false;
      for (const p of replay) {
        if (!isVisibleText(p)) out.push(p);
        else if (!placed && text) {
          out.push({ text });
          placed = true;
        }
      }
      if (!placed && text) out.push({ text });
      replay = out;
    }
    return replay;
  }
  // A turn from another provider (Claude or the mock): its reasoning blocks can't be used by Gemini, and
  // its tool calls carry no Gemini signature, so they are summarised as text.
  const out: GeminiPart[] = [];
  for (const b of blocks) {
    if (b.type === 'text' && b.text) out.push({ text: String(b.text) });
    else if (b.type === 'tool_use') {
      calls.set(String(b.id), { name: String(b.name), native: false });
      out.push({ text: `(The assistant used the ${String(b.name)} tool with: ${JSON.stringify(b.input ?? {})})` });
    }
  }
  return out;
}

function userParts(blocks: Block[], calls: Map<string, CallInfo>): GeminiPart[] {
  const out: GeminiPart[] = [];
  for (const b of blocks) {
    if (b.type === 'text' && b.text) out.push({ text: String(b.text) });
    else if (b.type === 'tool_result') {
      const call = calls.get(String(b.tool_use_id));
      const output = toolResultText(b.content);
      if (call?.native) {
        out.push({
          functionResponse: {
            ...(call.callId ? { id: call.callId } : {}),
            name: call.name,
            response: b.is_error ? { error: parseJson(output) } : { output: parseJson(output) },
          },
        });
      } else {
        out.push({ text: `(Result of the ${call?.name ?? 'earlier'} tool: ${output})` });
      }
    }
  }
  return out;
}

export function toGeminiRequest(body: RequestBody): Record<string, unknown> {
  const calls = new Map<string, CallInfo>();
  const contents: GeminiContent[] = [];
  for (const m of body.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    const parts = m.role === 'assistant' ? modelParts(blocks, calls) : userParts(blocks, calls);
    if (parts.length) contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }
  const system = typeof body.system === 'string' ? body.system : (body.system ?? []).map((b) => b.text).join('\n\n');
  const tools = body.tools ?? [];
  const format = body.output_config?.format;
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
    ...(tools.length
      ? {
          tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description ?? '', parametersJsonSchema: toGeminiSchema(t.input_schema) })) }],
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        }
      : {}),
    generationConfig: {
      ...(body.max_tokens ? { maxOutputTokens: body.max_tokens } : {}),
      thinkingConfig: { thinkingLevel: GEMINI_THINKING_LEVEL },
      ...(format?.type === 'json_schema' ? { responseMimeType: 'application/json', responseJsonSchema: format.schema } : {}),
    },
  };
}

// ---------- Response: Gemini -> Claude Messages ----------

/** A response the SDK raises as an APIError with this status (so the turn sends its safe notice). */
export function errorResponse(status: number, message: string): Response {
  const type =
    { 400: 'invalid_request_error', 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 404: 'not_found_error', 408: 'timeout_error', 429: 'rate_limit_error' }[status] ?? 'api_error';
  return new Response(JSON.stringify({ type: 'error', error: { type, message: message.slice(0, 300) } }), { status, headers: { 'content-type': 'application/json' } });
}

const ok = (message: Record<string, unknown>) => new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } });

function usageOf(meta: unknown) {
  const u = (meta ?? {}) as Record<string, number | undefined>;
  return {
    input_tokens: u.promptTokenCount ?? 0,
    output_tokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: u.cachedContentTokenCount ?? 0,
    gemini: meta ?? null,
  };
}

/** Converts a generateContent response; returns an error Response for anything unusable. */
export function fromGeminiResponse(json: unknown, requestedModel: string): Response {
  if (!json || typeof json !== 'object') return errorResponse(502, 'Gemini returned a malformed response.');
  const data = json as { candidates?: unknown; promptFeedback?: { blockReason?: string }; modelVersion?: string; responseId?: string; usageMetadata?: unknown };
  const base = {
    id: data.responseId ? `msg_gm_${data.responseId}` : newId('msg'),
    type: 'message',
    role: 'assistant',
    model: data.modelVersion || requestedModel,
    stop_sequence: null,
    usage: usageOf(data.usageMetadata),
  };
  const declined = (why: string) => ok({ ...base, content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: null, explanation: why } });

  const candidate = Array.isArray(data.candidates) ? (data.candidates[0] as { content?: { parts?: unknown }; finishReason?: string } | undefined) : undefined;
  if (!candidate) {
    if (data.promptFeedback?.blockReason) return declined(`Gemini blocked the request (${data.promptFeedback.blockReason}).`);
    return errorResponse(502, 'Gemini returned no candidates.');
  }
  const finish = candidate.finishReason ?? 'STOP';
  if (DECLINED.has(finish)) return declined(`Gemini stopped the reply (${finish}).`);
  if (finish !== 'STOP' && finish !== 'MAX_TOKENS') return errorResponse(502, `Gemini could not complete the reply (${finish}).`);

  const parts = candidate.content?.parts ?? [];
  if (!Array.isArray(parts)) return errorResponse(502, 'Gemini returned malformed content.');
  const content: Block[] = [];
  parts.forEach((part: GeminiPart, index) => {
    if (!part || typeof part !== 'object') return;
    if (part.functionCall) {
      const { name, args } = part.functionCall;
      content.push({ type: 'tool_use', id: newId('toolu'), name: typeof name === 'string' ? name : '', input: args && typeof args === 'object' && !Array.isArray(args) ? args : {}, [GEMINI_PART_INDEX]: index });
    } else if (isVisibleText(part) && part.text) {
      content.push({ type: 'text', text: part.text, citations: null });
    }
  });
  if (content.some((b) => b.type === 'tool_use' && !b.name)) return errorResponse(502, 'Gemini returned a function call without a name.');
  // The raw parts ride on the first text block when there is one (it survives a cut-off tool call),
  // otherwise on the first block.
  const holder = content.find((b) => b.type === 'text') ?? content[0];
  if (holder) holder[GEMINI_PARTS] = parts;

  const hasCalls = content.some((b) => b.type === 'tool_use');
  const stop_reason = finish === 'MAX_TOKENS' ? 'max_tokens' : hasCalls ? 'tool_use' : 'end_turn';
  return ok({ ...base, content, stop_reason, stop_details: null });
}

function geminiError(status: number, body: string): Response {
  let message = '';
  let keyRejected = false;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; status?: string; details?: { reason?: string }[] } };
    message = parsed.error?.message ?? '';
    keyRejected = (parsed.error?.details ?? []).some((d) => d?.reason === 'API_KEY_INVALID');
  } catch {
    // Not JSON (for example a proxy error page); report the status only.
  }
  // Gemini answers an invalid key with 400 API_KEY_INVALID; report it as the authentication error it is.
  return errorResponse(keyRejected ? 401 : status, `Gemini API error ${status}${message ? `: ${message}` : ''}`);
}

// ---------- Overload retry ----------

/**
 * 429 (rate limit or quota) and 503 (overloaded) mean Gemini turned the request away, and Google's
 * troubleshooting guide says to retry them after a short wait. They get one retry of the identical
 * request. The first attempt generated nothing, so no reply or tool call can come back twice.
 * No other failure is retried.
 */
const RETRY_STATUSES = new Set([429, 503]);
/** The wait without a Retry-After header: one second, plus up to half a second of jitter. */
const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_JITTER_MS = 500;
/** A longer requested wait is not honoured: the error is returned, and the turn sends its notice. */
const RETRY_MAX_DELAY_MS = 5_000;
/** The retry is sent only if at least this long would be left before the request's deadline. */
const RETRY_MIN_TIME_LEFT_MS = 8_000;

/** The wait a valid Retry-After header asks for (seconds, or an HTTP date), in ms; null if absent or invalid. */
function retryAfterMs(value: string | null, now: number): number | null {
  const v = value?.trim() ?? '';
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const date = v ? Date.parse(v) : Number.NaN;
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/**
 * When the request has to be finished: the Anthropic SDK sends this request's timeout (whole seconds,
 * rounded down) as X-Stainless-Timeout and aborts the request when it runs out. Null when not known.
 */
function deadlineOf(headers: HeadersInit | undefined, started: number): number | null {
  const seconds = Number(new Headers(headers).get('x-stainless-timeout') ?? Number.NaN);
  return Number.isFinite(seconds) && seconds > 0 ? started + seconds * 1000 : null;
}

/** Waits `ms`, or rejects as soon as `signal` aborts (the request's deadline, or the caller giving up). */
function pause(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type GeminiFetchOptions = {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Tests only: the clock, the wait and the jitter used by the overload retry. */
  timing?: { now?: () => number; sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>; random?: () => number };
};

/** A `fetch` for the Anthropic SDK that sends each Messages request to Gemini instead. */
export function createGeminiFetch({ apiKey, baseUrl = GEMINI_API_BASE, fetch: send = globalThis.fetch, timing = {} }: GeminiFetchOptions): typeof fetch {
  const { now = Date.now, sleep = pause, random = Math.random } = timing;
  return async (input, init) => {
    const started = now();
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!new URL(url).pathname.endsWith('/v1/messages')) return errorResponse(404, 'Only message requests are supported with Gemini.');
    let body: RequestBody;
    try {
      body = JSON.parse(String(init?.body ?? ''));
    } catch {
      return errorResponse(400, 'Invalid request body.');
    }
    const endpoint = `${baseUrl}/models/${encodeURIComponent(body.model)}:generateContent`;
    const request: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(toGeminiRequest(body)),
      signal: init?.signal,
    };
    let response = await send(endpoint, request);
    let text = await response.text();
    if (RETRY_STATUSES.has(response.status)) {
      // Retry once if the wait is short enough and the deadline still leaves time for the retry to finish.
      const delay = retryAfterMs(response.headers.get('retry-after'), now()) ?? RETRY_BASE_DELAY_MS + Math.floor(random() * RETRY_JITTER_MS);
      const deadline = deadlineOf(init?.headers, started);
      if (delay <= RETRY_MAX_DELAY_MS && deadline !== null && deadline - now() - delay >= RETRY_MIN_TIME_LEFT_MS) {
        console.warn(`[ai] Gemini answered HTTP ${response.status}; retrying once in ${delay} ms`);
        await sleep(delay, init?.signal);
        response = await send(endpoint, request);
        text = await response.text();
      }
    }
    if (!response.ok) return geminiError(response.status, text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return errorResponse(502, 'Gemini returned a response that is not JSON.');
    }
    return fromGeminiResponse(json, body.model);
  };
}
