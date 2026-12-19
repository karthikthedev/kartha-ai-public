/**
 * Serves the API (the same handler as netlify/functions/api.mts) from one warm Node process for local
 * development. `npm run dev` starts it automatically and Astro proxies /api/* to it.
 *
 * Why not the Netlify function emulation? It starts a fresh worker for every request, and inside the
 * Vite dev server each cold start is slow (Vite's module hooks apply to every import), so each API call
 * took about 8 seconds. Production functions stay warm between requests, like this server.
 * `npm run dev:netlify` still runs the full Netlify emulation when you need to check it.
 */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { handleApiRequest, runScheduledSmsCheck } from '../src/server/main.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const port = Number(process.env.KARTHA_DEV_API_PORT ?? 8788);

const server = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
      else if (value !== undefined) headers.set(key, value);
    }
    // The browser's Host (the Astro dev server), so same-origin checks see the address it used.
    const request = new Request(`http://${req.headers.host ?? `127.0.0.1:${port}`}${req.url ?? '/'}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
    });
    const response = await handleApiRequest(request, { clientIp: req.socket.remoteAddress ?? '127.0.0.1' });
    const outHeaders: Record<string, string | string[]> = {};
    response.headers.forEach((value, key) => {
      if (key !== 'set-cookie') outHeaders[key] = value;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) outHeaders['set-cookie'] = cookies;
    res.writeHead(response.status, outHeaders);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('[dev-api] request failed:', error);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'server_error', message: 'Dev API error (see terminal).' } }));
  }
});

server.listen(port, '127.0.0.1', () => console.log(`[dev-api] API ready on http://127.0.0.1:${port} (restarts when src/server changes)`));

// The scheduled check for booking SMS, as Netlify runs netlify/functions/sms-reconcile.mts in production:
// every minute. It does nothing (and opens no database connection) while booking SMS is off.
setInterval(() => {
  runScheduledSmsCheck().catch((error) => console.error('[dev-api] the scheduled SMS check failed:', error instanceof Error ? error.message : error));
}, 60_000).unref();
