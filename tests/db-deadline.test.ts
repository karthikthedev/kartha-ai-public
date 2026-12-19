import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { createDatabase, DatabaseDeadlineError, MIN_QUERY_MS, withQueryDeadline, type Database } from '../src/server/db/client.ts';
import { startTestDatabase, type TestDatabase } from './helpers/database.ts';

/** A Postgres message as a server sends it: a type byte, then a 4-byte length that counts itself. */
function message(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const AUTHENTICATION_OK = message('R', Buffer.from([0, 0, 0, 0]));
const readyForQuery = (status: 'I' | 'T') => message('Z', Buffer.from(status, 'latin1'));
const commandComplete = (tag: string) => message('C', Buffer.from(`${tag}\0`, 'latin1'));

/**
 * A stand-in Postgres server on a local port, for what the test database can't do: never answer. It lets
 * a client in without a password (with `stuck`, it never does), answers BEGIN, and leaves every other
 * query unanswered. It records the text of each query it was sent, and which connections are still open.
 */
async function silentPostgres(options: { stuck?: boolean } = {}) {
  const sockets = new Set<Socket>();
  const queries: string[] = [];
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let started = false;
    socket.on('data', (chunk: Buffer) => {
      if (options.stuck) return;
      if (!started) {
        started = true; // the client's startup message: let it in
        socket.write(Buffer.concat([AUTHENTICATION_OK, readyForQuery('I')]));
        return;
      }
      if (chunk[0] !== 0x51) return; // only simple queries ('Q'): the client's goodbye ('X') isn't one
      const text = chunk.toString('utf8', 5, chunk.readInt32BE(1));
      queries.push(text);
      if (text === 'BEGIN') socket.write(Buffer.concat([commandComplete('BEGIN'), readyForQuery('T')]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `postgres://kartha@127.0.0.1:${port}/kartha`,
    queries,
    connections: () => connections,
    open: () => sockets.size,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Runs `test` with a database on a stand-in server, both closed afterwards (the server first, so nothing waits on it). */
async function withSilentDatabase(options: { stuck?: boolean }, test: (db: Database, server: Awaited<ReturnType<typeof silentPostgres>>) => Promise<void>) {
  const server = await silentPostgres(options);
  // The pool's own limits are far beyond the test's: what stops each wait below is the deadline.
  const db = createDatabase(server.url, { connectTimeoutMs: 60_000, queryTimeoutMs: 60_000 });
  try {
    await test(db, server);
  } finally {
    await server.close();
    await db.close();
  }
}

const failure = (promise: Promise<unknown>) => promise.then(
  () => {
    throw new Error('expected it to fail');
  },
  (error: unknown) => error,
);

describe('a deadline for database work (withQueryDeadline)', () => {
  it('cuts off a query the database never answers at the deadline, and closes its connection', async () => {
    await withSilentDatabase({}, async (db, server) => {
      const started = Date.now();
      const error = await failure(withQueryDeadline({ at: started + 800, clock: Date.now }, () => db.query('SELECT 1')));
      const took = Date.now() - started;
      expect(error).toMatchObject({ message: 'Query read timeout' });
      expect(server.queries).toEqual(['SELECT 1']);
      // At the deadline, not at the pool's 60-second query limit.
      expect(took).toBeGreaterThanOrEqual(600);
      expect(took).toBeLessThan(10_000);
      // The connection may still be running the query, so it is closed, never reused.
      await vi.waitFor(() => expect(server.open()).toBe(0), { timeout: 5_000 });
    });
  });

  it("cuts off a query at the deadline's own query limit when that comes first", async () => {
    await withSilentDatabase({}, async (db, server) => {
      const started = Date.now();
      const error = await failure(withQueryDeadline({ at: started + 60_000, clock: Date.now, queryTimeoutMs: 500 }, () => db.query('SELECT 1')));
      expect(error).toMatchObject({ message: 'Query read timeout' });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(server.queries).toEqual(['SELECT 1']);
    });
  });

  it(`refuses a query or a transaction with less than ${MIN_QUERY_MS} ms left, without connecting at all`, async () => {
    await withSilentDatabase({}, async (db, server) => {
      const deadline = { at: 10_000 + MIN_QUERY_MS - 1, clock: () => 10_000 };
      expect(await failure(withQueryDeadline(deadline, () => db.query('SELECT 1')))).toBeInstanceOf(DatabaseDeadlineError);
      let ran = false;
      expect(await failure(withQueryDeadline(deadline, () => db.transaction(async () => void (ran = true))))).toBeInstanceOf(DatabaseDeadlineError);
      expect(ran).toBe(false);
      expect(server.connections()).toBe(0);
      // With exactly MIN_QUERY_MS left, a query is still started.
      const enough = failure(withQueryDeadline({ at: Date.now() + MIN_QUERY_MS + 200, clock: Date.now }, () => db.query('SELECT 1')));
      expect(await enough).toMatchObject({ message: 'Query read timeout' });
      expect(server.connections()).toBe(1);
    });
  });

  it('stops waiting for a connection at the deadline, or at its own connection limit if that comes first', async () => {
    await withSilentDatabase({ stuck: true }, async (db, server) => {
      const started = Date.now();
      expect(await failure(withQueryDeadline({ at: started + 600, clock: Date.now }, () => db.query('SELECT 1')))).toBeInstanceOf(DatabaseDeadlineError);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(server.connections()).toBe(1);
      expect(server.queries).toEqual([]);
    });
    await withSilentDatabase({ stuck: true }, async (db) => {
      const started = Date.now();
      const error = await failure(withQueryDeadline({ at: started + 60_000, clock: Date.now, connectTimeoutMs: 500 }, () => db.transaction(async () => undefined)));
      expect(error).toMatchObject({ message: 'timeout exceeded when trying to connect' });
      expect(error).not.toBeInstanceOf(DatabaseDeadlineError);
      expect(Date.now() - started).toBeLessThan(10_000);
    });
  });

  it('closes the connection of a transaction whose query was cut off, sending no ROLLBACK behind it', async () => {
    await withSilentDatabase({}, async (db, server) => {
      const error = await failure(withQueryDeadline({ at: Date.now() + 800, clock: Date.now }, () => db.transaction((tx) => tx.query('SELECT 1'))));
      expect(error).toMatchObject({ message: 'Query read timeout' });
      expect(server.queries).toEqual(['BEGIN', 'SELECT 1']);
      await vi.waitFor(() => expect(server.open()).toBe(0), { timeout: 5_000 });
    });
  });

  it('refuses the rest of a transaction once the deadline is too close, and closes its connection instead of a ROLLBACK it has no time for', async () => {
    await withSilentDatabase({}, async (db, server) => {
      let now = 0;
      const error = await failure(
        withQueryDeadline({ at: 10_000, clock: () => now }, () =>
          db.transaction(async (tx) => {
            now = 10_000 - MIN_QUERY_MS + 1;
            await tx.query('SELECT 1');
          }),
        ),
      );
      expect(error).toBeInstanceOf(DatabaseDeadlineError);
      expect(server.queries).toEqual(['BEGIN']);
      await vi.waitFor(() => expect(server.open()).toBe(0), { timeout: 5_000 });
    });
  });
});

describe('a deadline with a real database (PGlite, through the same pg driver)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await startTestDatabase({ migrations: false });
    await t.db.query('CREATE TABLE deadline_check (n integer PRIMARY KEY)');
  });
  afterAll(async () => {
    await t?.stop();
  });

  const rows = async (from: number) => (await t.db.query<{ n: number }>('SELECT n FROM deadline_check WHERE n >= $1 ORDER BY n', [from])).rows.map((row) => row.n);

  it('runs queries and transactions inside a deadline exactly as outside one', async () => {
    await withQueryDeadline({ at: Date.now() + 20_000, clock: Date.now }, async () => {
      expect((await t.db.query<{ one: number }>('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
      expect(await t.db.transaction(async (tx) => (await tx.query('INSERT INTO deadline_check VALUES (1), (2)')).rowCount)).toBe(2);
      // The database's own error rolls the transaction back, and the connection is used again.
      expect(await failure(t.db.transaction(async (tx) => {
        await tx.query('INSERT INTO deadline_check VALUES (3)');
        await tx.query('INSERT INTO deadline_check VALUES (1)');
      }))).toMatchObject({ code: '23505' });
      // So does an error of the work itself.
      expect(await failure(t.db.transaction(async (tx) => {
        await tx.query('INSERT INTO deadline_check VALUES (4)');
        throw new Error('changed its mind');
      }))).toMatchObject({ message: 'changed its mind' });
      expect(await rows(0)).toEqual([1, 2]);
    });
    // Outside the deadline nothing has changed.
    expect(await rows(0)).toEqual([1, 2]);
  });

  it('leaves nothing behind of a transaction it refused to finish: closing its connection rolls it back', async () => {
    let now = 0;
    const error = await failure(
      withQueryDeadline({ at: 10_000, clock: () => now }, () =>
        t.db.transaction(async (tx) => {
          await tx.query('INSERT INTO deadline_check VALUES (10)');
          now = 10_000 - MIN_QUERY_MS + 1; // the database was slow: too little time is left
          await tx.query('INSERT INTO deadline_check VALUES (11)');
        }),
      ),
    );
    expect(error).toBeInstanceOf(DatabaseDeadlineError);
    // The next query, outside the deadline, gets a new connection and finds no row from the transaction.
    await vi.waitFor(async () => expect(await rows(10)).toEqual([]), { timeout: 5_000 });
    // And a deadline set for one stretch of work never reaches past it.
    expect((await t.db.query<{ one: number }>('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
  });
});
