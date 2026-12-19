import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/server/config.ts';
import { createDatabase } from '../src/server/db/client.ts';
import { isLocalHost, readDatabaseUrl, UNREADABLE_DATABASE_URL } from '../src/server/db/target.ts';

/**
 * A DATABASE_URL that can't be read must never be quoted: Node's own `new URL` error, and the `pg` driver's,
 * print the whole string, password included, into a terminal or into Netlify's logs.
 */
const PASSWORD = 'SECRETPW';
// An unencoded `#` and a second `@` in the password: not a URL.
const UNREADABLE = `postgres://user:${PASSWORD}#x@@db.example.test/neondb`;
const script = (name: string) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));

describe('reading DATABASE_URL', () => {
  it('reads a connection string, and knows which hosts are this computer', () => {
    expect(readDatabaseUrl('postgres://u:p@127.0.0.1:5432/db')?.hostname).toBe('127.0.0.1');
    expect(readDatabaseUrl(UNREADABLE)).toBeNull();
    expect(readDatabaseUrl('')).toBeNull();
    for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]']) expect(isLocalHost(host), host).toBe(true);
    expect(isLocalHost('localhost.evil.example')).toBe(false);
    expect(readDatabaseUrl('postgres://u:p@[::1]:5432/db')?.hostname).toBe('[::1]');
  });

  it('is refused by the app without quoting it: the config names a problem, and createDatabase throws a plain error', () => {
    const env: Record<string, string> = { DATABASE_URL: UNREADABLE, KARTHA_HASH_SECRET: 'x'.repeat(40), AI_PROVIDER: 'mock' };
    const result = loadConfig((name) => env[name]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems).toContain(UNREADABLE_DATABASE_URL);
      expect(JSON.stringify(result.problems)).not.toContain(PASSWORD);
    }
    let thrown: unknown;
    try {
      createDatabase(UNREADABLE);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).toBe(UNREADABLE_DATABASE_URL);
    expect(Object.keys(thrown as object)).toEqual([]); // Node's ERR_INVALID_URL carries the string as `input`
  });
});

describe('every script that reads DATABASE_URL, run for real with one that cannot be read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kartha-bad-url-'));
  const example = JSON.parse(readFileSync(new URL('../scripts/clinic-setup.example.json', import.meta.url), 'utf8'));
  const setupFile = join(dir, 'clinic.json');
  writeFileSync(setupFile, JSON.stringify({ ...example, exophone: '08047000000', bookingDays: undefined }));

  /** The script as `node scripts/<name>` runs it: an empty folder (no .env) and only the variables it needs. */
  const run = (name: string, args: string[] = []) => {
    const env: NodeJS.ProcessEnv = { DATABASE_URL: UNREADABLE };
    for (const keep of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP']) if (process.env[keep]) env[keep] = process.env[keep];
    const result = spawnSync(process.execPath, [script(name), ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  };

  const scripts: [name: string, args: string[]][] = [
    ['db-migrate.ts', []],
    ['db-migrate.ts', ['--allow-remote', '--expect-host=db.example.test']],
    ['db-seed.ts', ['--allow-remote']],
    ['admin-grant.ts', ['list']],
    ['account-recover.ts', ['find']],
    ['clinic-setup.ts', ['--business', 'x', '--file', setupFile, '--allow-remote']],
  ];
  for (const [name, args] of scripts) {
    it(`${name} ${args.join(' ')}`.trim() + ' stops, says why, and prints no password', () => {
      const { status, output } = run(name, args);
      expect(status, output).not.toBe(0);
      expect(output).toContain('not a valid URL');
      expect(output).not.toContain(PASSWORD);
      expect(output).not.toContain('ERR_INVALID_URL');
      expect(output).not.toContain('db.example.test');
    });
  }
  it('cleans up', () => {
    rmSync(dir, { recursive: true, force: true });
  });
});
