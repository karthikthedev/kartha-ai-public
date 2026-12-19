/**
 * Local development: the site (astro dev) plus the API (scripts/dev-api.ts), in one command.
 *
 *   npm run dev            site on http://localhost:4321, API proxied at /api/*
 *
 * The API restarts automatically when files in src/server or src/shared change. The database is not
 * started here: run `npm run db:local` in another terminal (or point DATABASE_URL at another server).
 */
import { spawn, type ChildProcess } from 'node:child_process';

const apiPort = process.env.KARTHA_DEV_API_PORT ?? '8788';
const env = { ...process.env, KARTHA_DEV_API: `http://127.0.0.1:${apiPort}`, KARTHA_DEV_API_PORT: apiPort };
const children: ChildProcess[] = [];

function run(label: string, command: string, args: string[]) {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (chunk: Buffer) =>
    chunk
      .toString()
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => `[${label}] ${line}`)
      .join('\n');
  child.stdout?.on('data', (c: Buffer) => console.log(prefix(c)));
  child.stderr?.on('data', (c: Buffer) => console.error(prefix(c)));
  child.on('exit', (code) => {
    console.log(`[${label}] exited (${code ?? 'signal'})`);
    shutdown(code ?? 0);
  });
  children.push(child);
}

let stopping = false;
function shutdown(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exit(code);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

run('api', process.execPath, ['--watch-path=src/server', '--watch-path=src/shared', 'scripts/dev-api.ts']);
run('site', process.execPath, ['node_modules/astro/bin/astro.mjs', 'dev', ...process.argv.slice(2)]);
