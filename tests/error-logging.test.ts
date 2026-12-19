/**
 * What an unexpected failure writes to the logs. Netlify keeps the logs, so they must never carry a
 * patient's phone number: a database error's message and detail can quote a row ("Failing row contains
 * (…, +91…)"), so the API's last-resort handler logs errors only as loggableError shows them
 * (src/server/log.ts). Regression for the handler that logged the whole error object.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { createApp } from '../src/server/app.ts';
import type { RequestContext } from '../src/server/context.ts';
import { json, Router } from '../src/server/http.ts';
import { loggableError } from '../src/server/log.ts';
import { createTestApp, ORIGIN, type TestApp } from './helpers/app.ts';

const PHONE = '+919845012345';

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp();
  // A throwaway table whose CHECK refuses the row: Postgres then quotes the whole row, phone included.
  await app.t.db.query(`CREATE TABLE log_probe (phone text NOT NULL CHECK (phone LIKE 'x%'))`);
});
afterAll(() => app.stop());
afterEach(() => vi.restoreAllMocks());

/** The API's handler around one route that fails the given way, with every console.error line it writes. */
async function failing(handler: (ctx: RequestContext) => Promise<Response>, path = '/api/probe') {
  const router = new Router<RequestContext>().add('GET', path, handler);
  const lines: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
  const response = await createApp(app.deps, router)(new Request(`${ORIGIN}${path}`, { headers: { origin: ORIGIN } }));
  return { response, body: await response.text(), log: lines.join('\n') };
}

describe('the API’s unexpected-error log', () => {
  it('logs a database error by its code and constraint, never the row it quotes', async () => {
    const { response, body, log } = await failing(async (ctx) => {
      await ctx.deps.db.query(`INSERT INTO log_probe (phone) VALUES ($1)`, [PHONE]);
      return json({ ok: true });
    });
    expect(response.status).toBe(500);
    expect(body).not.toContain(PHONE);
    expect(log).toContain('database error 23514');
    expect(log).toContain('log_probe_phone_check');
    expect(log).not.toContain(PHONE);
    expect(log).not.toContain('9845012345');
    expect(log).not.toMatch(/Failing row/i);
  });

  it('logs a database error whose message quotes the value by its code alone', async () => {
    const { log } = await failing(async (ctx) => {
      await ctx.deps.db.query(`SELECT $1::uuid`, [PHONE]); // invalid input syntax for type uuid: "+91…"
      return json({ ok: true });
    });
    expect(log).toContain('database error 22P02');
    expect(log).not.toContain('9845012345');
  });

  it('masks a phone number in any other error, and keeps a few stack lines to trace it', async () => {
    const { response, log } = await failing(async () => {
      throw new TypeError(`could not read the booking for ${PHONE}`);
    });
    expect(response.status).toBe(500);
    expect(log).toContain('TypeError: could not read the booking for [number]');
    expect(log).not.toContain('9845012345');
    expect(log).toMatch(/\n\s+at /); // stack frames follow the message
  });

  it('still hides the Exotel secret in the path it logs', async () => {
    const { log } = await failing(async () => {
      throw new Error('boom');
    }, '/api/exotel/a-very-secret-path-segment/step');
    expect(log).toContain('/api/exotel/[secret]');
    expect(log).not.toContain('a-very-secret-path-segment');
  });

  it('logs background work that fails after the response the same way', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    let finished: Promise<unknown> | undefined;
    const router = new Router<RequestContext>().add('GET', '/api/probe', async (ctx) => {
      ctx.defer(async () => {
        await ctx.deps.db.query(`INSERT INTO log_probe (phone) VALUES ($1)`, [PHONE]);
      });
      return json({ ok: true });
    });
    // Without a test `defer`, the app runs deferred work itself and hands it to waitUntil.
    const handler = createApp({ ...app.deps, defer: undefined }, router);
    const response = await handler(new Request(`${ORIGIN}/api/probe`, { headers: { origin: ORIGIN } }), {
      waitUntil: (promise) => void (finished = promise),
    });
    expect(response.status).toBe(200);
    await finished;
    const log = lines.join('\n');
    expect(log).toContain('background work failed: database error 23514');
    expect(log).not.toContain('9845012345');
  });
});

describe('loggableError', () => {
  it('adds stack lines only when asked, and never for a database error', () => {
    const plain = new Error('fetch failed for 9845012345');
    expect(loggableError(plain)).toBe('Error: fetch failed for [number]');
    expect(loggableError(plain, { frames: 3 }).split('\n').length).toBeLessThanOrEqual(4);
    const dbError = Object.assign(new Error(`new row violates check constraint, Failing row contains (${PHONE})`), {
      severity: 'ERROR',
      code: '23514',
      table: 'appointments',
      constraint: 'appointments_phone_check',
      detail: `Failing row contains (${PHONE}).`,
    });
    expect(loggableError(dbError, { frames: 5 })).toBe('database error 23514 (appointments, appointments_phone_check)');
  });
});

describe('every console line that reports an error (SEC-8)', () => {
  it('shows it through loggableError, never its raw message, which can quote a row or a phone number', () => {
    const roots = ['../src/server', '../netlify/functions'].map((dir) => new URL(dir + '/', import.meta.url));
    // A whole console call, up to its closing `;`, so a raw error on a continuation line is seen too.
    const call = /console\.(?:error|warn|info|log)\(([^;]*)/g;
    const raw = /\.message\b|\$\{(?:error|err|e)\}|String\((?:error|err|e)\)|,\s*(?:error|err|e)\s*\)|:\s*error\s*\)/;
    const offenders: string[] = [];
    for (const root of roots) {
      for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => /\.(ts|mts)$/.test(name))) {
        const text = readFileSync(new URL(file, root), 'utf8');
        for (const match of text.matchAll(call)) {
          if (raw.test(match[1]) && !match[1].includes('loggableError')) offenders.push(`${file}:${text.slice(0, match.index).split('\n').length}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
