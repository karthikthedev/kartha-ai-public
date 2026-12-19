/**
 * Local PostgreSQL for development, with no installation: PGlite (Postgres compiled to WebAssembly)
 * served over the normal Postgres wire protocol, so the app connects with DATABASE_URL like it would
 * to a real server.
 *
 *   npm run db:local               data kept in .data/pglite (gitignored)
 *   npm run db:local -- --memory   throwaway in-memory database
 *
 * Use DATABASE_POOL_MAX=1 with this server (see .env.example). PGlite runs one query at a time.
 * It is for local development and tests only; production needs a real PostgreSQL server.
 */
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const inMemory = process.argv.includes('--memory');
const port = Number(process.env.LOCAL_DB_PORT ?? 54329);
const dataDir = fileURLToPath(new URL('../.data/pglite', import.meta.url));

if (!inMemory) mkdirSync(dataDir, { recursive: true });
const db = await PGlite.create(inMemory ? undefined : dataDir);
const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port, maxConnections: 8 });
await server.start();

console.log(`Local PGlite database is running (${inMemory ? 'in memory' : dataDir}).`);
console.log(`  DATABASE_URL=postgres://postgres:postgres@127.0.0.1:${port}/postgres`);
console.log('Press Ctrl+C to stop.');

const shutdown = async () => {
  await server.stop();
  await db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
