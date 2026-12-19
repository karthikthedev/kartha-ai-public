import { z } from 'zod';

/** An error with a safe, user-facing message. Anything else becomes a generic 500. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: Record<string, string>;
  readonly headers?: Record<string, string>;
  /** Structured facts the caller can act on, e.g. the bookings a schedule change would move. */
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    extra: { fields?: Record<string, string>; headers?: Record<string, string>; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = extra.fields;
    this.headers = extra.headers;
    this.details = extra.details;
  }
}

/**
 * Headers for every API response. netlify.toml [[headers]] only apply to static files,
 * so function responses must carry their own.
 */
const API_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

export function json(body: unknown, init: { status?: number; headers?: HeadersInit } = {}): Response {
  const headers = new Headers(API_HEADERS);
  for (const [key, value] of new Headers(init.headers)) headers.append(key, value);
  return new Response(init.status === 204 ? null : JSON.stringify(body), { status: init.status ?? 200, headers });
}

export function errorResponse(error: HttpError): Response {
  const body = {
    error: { code: error.code, message: error.message, ...(error.fields ? { fields: error.fields } : {}), ...(error.details ? { details: error.details } : {}) },
  };
  return json(body, { status: error.status, headers: error.headers });
}

const MAX_BODY_BYTES = 64 * 1024;

/** Parses and validates a JSON request body. Rejects other content types (blocks form-based CSRF). */
export async function readJson<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  const type = req.headers.get('content-type') ?? '';
  if (!/^application\/json\b/i.test(type)) throw new HttpError(415, 'unsupported_media_type', 'Send the request body as JSON.');
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large', 'The request is too large.');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'The request body is not valid JSON.');
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const fields: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.join('.') || '_';
      fields[key] ??= issue.message;
    }
    throw new HttpError(400, 'invalid_request', 'Please check the highlighted fields.', { fields });
  }
  return parsed.data;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Cross-site request forgery guard for state-changing requests: the browser-supplied Origin and
 * Sec-Fetch-Site headers must show the request came from this site. Combined with SameSite=Lax
 * cookies and JSON-only bodies this blocks cross-site form posts and fetches.
 */
export function assertSameOrigin(req: Request): void {
  if (!UNSAFE_METHODS.has(req.method)) return;
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') throw forbiddenOrigin();
  const origin = req.headers.get('origin');
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      throw forbiddenOrigin();
    }
    const hosts = new Set([new URL(req.url).host, req.headers.get('host'), req.headers.get('x-forwarded-host')].filter(Boolean));
    if (!hosts.has(originHost)) throw forbiddenOrigin();
  }
}

function forbiddenOrigin() {
  return new HttpError(403, 'forbidden_origin', 'This request must come from the Kartha website.');
}

export function getCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== name) continue;
    try {
      return decodeURIComponent(rest.join('='));
    } catch {
      return undefined; // A malformed value is treated as no cookie, not a server error.
    }
  }
  return undefined;
}

export function serializeCookie(name: string, value: string, maxAgeSeconds: number): string {
  // Path=/api: the browser only sends the session cookie to the API, never to pages or assets.
  return `${name}=${encodeURIComponent(value)}; Path=/api; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

// ---------- Routing ----------

export type RouteParams = Record<string, string>;
type Route<C> = { method: string; path: string; pattern: RegExp; keys: string[]; handler: (ctx: C, params: RouteParams) => Promise<Response> };

/** Minimal method + path router. Paths use `:name` segments, e.g. `/api/leads/:id`. */
export class Router<C> {
  private routes: Route<C>[] = [];

  add(method: string, path: string, handler: (ctx: C, params: RouteParams) => Promise<Response>): this {
    const keys: string[] = [];
    const source = path.replace(/:([a-zA-Z]+)/g, (_, key: string) => {
      keys.push(key);
      return '([^/]+)';
    });
    this.routes.push({ method, path, pattern: new RegExp(`^${source}$`), keys, handler });
    return this;
  }

  /** Every registered route, as written (tests use it to check that whole groups of routes are guarded). */
  list(): { method: string; path: string }[] {
    return this.routes.map(({ method, path }) => ({ method, path }));
  }

  /** Returns the matching handler, a 405 marker when only the method is wrong, or undefined. */
  match(method: string, pathname: string): { handler: Route<C>['handler']; params: RouteParams } | 'method_not_allowed' | undefined {
    let pathMatched = false;
    for (const route of this.routes) {
      const m = route.pattern.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      const params: RouteParams = {};
      try {
        route.keys.forEach((key, i) => (params[key] = decodeURIComponent(m[i + 1])));
      } catch {
        return undefined; // A malformed %-escape can't name anything that exists: 404, not 500.
      }
      return { handler: route.handler, params };
    }
    return pathMatched ? 'method_not_allowed' : undefined;
  }
}

export const uuidParam = z.uuid();

/** Validates a route parameter that must be a UUID; anything else is treated as "not found". */
export function parseId(value: string | undefined, what = 'Item'): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) throw new HttpError(404, 'not_found', `${what} not found.`);
  return parsed.data;
}
