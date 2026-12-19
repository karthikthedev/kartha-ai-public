import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { loggableError } from '../log.ts';
import { readDatabaseUrl, UNREADABLE_DATABASE_URL } from './target.ts';

/**
 * The moment by which no query may still be running, and the clock to read it by (Date.now, or a test's).
 * Set for a stretch of work with withQueryDeadline. `queryTimeoutMs` and `connectTimeoutMs`, when given,
 * are tighter limits for that work than the pool's own: one query, and one wait for a connection.
 */
export type QueryDeadline = { at: number; clock: () => number; queryTimeoutMs?: number; connectTimeoutMs?: number };

const deadlines = new AsyncLocalStorage<QueryDeadline>();

/**
 * Runs `fn` with every query it makes through a Database (createDatabase), directly or in a transaction,
 * bounded by `deadline`: none starts with less than MIN_QUERY_MS left, waiting for a connection stops at
 * the deadline, and each query's client-side timeout is cut to the time left. For work that a platform
 * stops at a fixed moment (a scheduled function's 30 seconds), so that a slow database can't hold it past
 * that moment. Client-side only: a query cut off is abandoned and its connection closed, but the database
 * may still finish it, so a write may still take effect.
 */
export function withQueryDeadline<T>(deadline: QueryDeadline, fn: () => Promise<T>): Promise<T> {
  return deadlines.run(deadline, fn);
}

/** A query refused, or a connection given up, because its deadline (withQueryDeadline) left no time for it. */
export class DatabaseDeadlineError extends Error {
  constructor() {
    super('no time left for a database query before the deadline');
    this.name = 'DatabaseDeadlineError';
  }
}

/** A query isn't started with less than this left before its deadline. */
export const MIN_QUERY_MS = 250;

/** Anything that can run a parameterised query: the pool itself or a transaction client. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export interface Database extends Queryable {
  /** Runs `fn` inside BEGIN/COMMIT on one connection, rolling back if it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type DatabaseOptions = {
  /**
   * Connections per process. 1 suits serverless functions (each instance serves one request at a
   * time) and is required for the local PGlite server. Code must therefore never query the pool
   * while it holds a transaction: use the `tx` it was given.
   */
  maxConnections?: number;
  /** How long to wait for a new connection before giving up. Default 10 seconds. */
  connectTimeoutMs?: number;
  /** How long one query may run before the client gives up on it (client-side). Default 20 seconds. */
  queryTimeoutMs?: number;
};

/** pg reads a per-query `query_timeout` from the query's config (Client#query); @types/pg doesn't list it. */
type TimedQuery = pg.QueryConfig & { query_timeout: number };

export function createDatabase(connectionString: string, options: DatabaseOptions = {}): Database {
  // pg's own parse error prints the whole string, password included, into the logs.
  if (!readDatabaseUrl(connectionString)) throw new Error(UNREADABLE_DATABASE_URL);
  const queryTimeoutMs = options.queryTimeoutMs ?? 20_000;
  const pool = new pg.Pool({
    connectionString,
    max: options.maxConnections ?? 1,
    // Fail fast instead of hanging a function invocation when the database is unreachable.
    connectionTimeoutMillis: options.connectTimeoutMs ?? 10_000,
    idleTimeoutMillis: 10_000,
    // Client-side limit for runaway queries. (A server-side statement_timeout startup parameter is
    // avoided on purpose: transaction-mode poolers such as PgBouncer can reject it.)
    query_timeout: queryTimeoutMs,
    allowExitOnIdle: true,
  });
  // An idle client can lose its connection (database restart, pooler timeout). Without a listener
  // that error would crash the process; the pool already discards the broken client.
  pool.on('error', (error) => {
    console.error('[db] idle client error:', loggableError(error));
  });

  /** What is left before the deadline; none worth a query is a DatabaseDeadlineError. */
  const leftBefore = (deadline: QueryDeadline): number => {
    const left = deadline.at - deadline.clock();
    if (left < MIN_QUERY_MS) throw new DatabaseDeadlineError();
    return left;
  };
  /** How long a query may run under `deadline`: its limit (or the pool's), or what is left, if less. */
  const timeLeft = (deadline: QueryDeadline): number => Math.min(deadline.queryTimeoutMs ?? queryTimeoutMs, leftBefore(deadline));

  /**
   * A connection, waited for no later than the deadline nor longer than its connection limit. One that
   * comes after that goes straight back to the pool.
   */
  async function connectBy(deadline: QueryDeadline): Promise<pg.PoolClient> {
    const left = leftBefore(deadline);
    const limit = deadline.connectTimeoutMs ?? Infinity;
    const pending = pool.connect();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(limit < left ? new Error('timeout exceeded when trying to connect') : new DatabaseDeadlineError()), Math.min(limit, left));
        }),
      ]);
    } catch (error) {
      pending.then(
        (client) => client.release(),
        () => undefined,
      );
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** One query on a connection, its client-side timeout cut to what is left before the deadline. */
  async function timedQuery<R extends pg.QueryResultRow>(client: pg.PoolClient, deadline: QueryDeadline, text: string, values?: unknown[]): Promise<pg.QueryResult<R>> {
    const config: TimedQuery = { text, values, query_timeout: timeLeft(deadline) };
    return client.query<R>(config);
  }

  return {
    async query<R extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>> {
      const deadline = deadlines.getStore();
      if (!deadline) return pool.query<R>(text, values);
      const client = await connectBy(deadline);
      try {
        const result = await timedQuery<R>(client, deadline, text, values);
        client.release();
        return result;
      } catch (error) {
        // As pool.query does, a connection whose query failed is closed, never reused: one cut off by its
        // timeout may still be running the query. One whose query was never started goes back.
        client.release(error instanceof DatabaseDeadlineError ? undefined : error instanceof Error ? error : true);
        throw error;
      }
    },
    async transaction(fn) {
      const deadline = deadlines.getStore();
      const client = deadline ? await connectBy(deadline) : await pool.connect();
      // Set when a query failed other than by the database's own answer (cut off by a timeout, or the
      // connection lost): the connection is then closed rather than reused, without waiting on a rollback
      // behind a query that may still be running, and the database ends the transaction itself.
      let broken: Error | undefined;
      async function run<R extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>> {
        try {
          return deadline ? await timedQuery<R>(client, deadline, text, values) : await client.query<R>(text, values);
        } catch (error) {
          if (!(error instanceof pg.DatabaseError) && !(error instanceof DatabaseDeadlineError)) broken ??= error instanceof Error ? error : new Error('query failed');
          throw error;
        }
      }
      let began = false;
      try {
        await run('BEGIN');
        began = true;
        const result = await fn({ query: run });
        await run('COMMIT');
        return result;
      } catch (error) {
        if (began && !broken) {
          await run('ROLLBACK').catch((again: unknown) => {
            // Out of time, or the rollback failed: closing the connection rolls the transaction back.
            broken ??= again instanceof Error ? again : new Error('rollback failed');
          });
        }
        throw error;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

/** Returns the single row of a result, or undefined. Throws if there is more than one. */
export function maybeOne<R extends pg.QueryResultRow>(result: pg.QueryResult<R>): R | undefined {
  if (result.rows.length > 1) throw new Error(`Expected at most one row, got ${result.rows.length}`);
  return result.rows[0];
}

export function one<R extends pg.QueryResultRow>(result: pg.QueryResult<R>): R {
  const row = maybeOne(result);
  if (!row) throw new Error('Expected exactly one row, got none');
  return row;
}

/** Postgres error codes the app reacts to. */
export const pgErrorCodes = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  undefinedColumn: '42703',
} as const;

export function isPgError(error: unknown, code?: string): error is pg.DatabaseError {
  return error instanceof pg.DatabaseError && (code === undefined || error.code === code);
}
