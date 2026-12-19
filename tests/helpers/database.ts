import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createDatabase, type Database } from '../../src/server/db/client.ts';
import { migrate } from '../../src/server/db/migrate.ts';

export type TestDatabase = { db: Database; url: string; stop(): Promise<void> };

/**
 * A fresh, fully migrated, in-memory PostgreSQL (PGlite) for one test file, reached through the
 * real `pg` driver over a local socket — the same code path the app uses in production.
 */
export async function startTestDatabase(options: { migrations?: string | URL | false } = {}): Promise<TestDatabase> {
  const pglite = await PGlite.create();
  const server = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0, maxConnections: 4 });
  await server.start();
  const url = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
  const db = createDatabase(url, { maxConnections: 1 });
  // `migrations`: another folder (e.g. only the older files, to test an upgrade), or false for an empty database.
  if (options.migrations !== false) await migrate(db, options.migrations);
  return {
    db,
    url,
    async stop() {
      await db.close();
      await server.stop();
      await pglite.close();
    },
  };
}
