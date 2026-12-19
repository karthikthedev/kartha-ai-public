/**
 * Reading DATABASE_URL without ever quoting it. A connection string holds the database password, and Node's
 * uncaught `new URL(bad)` error (and the `pg` driver's) prints the whole string, so every place that parses it
 * goes through readDatabaseUrl and, when it can't be read, says UNREADABLE_DATABASE_URL, which names no value.
 */

/** Hosts a script may treat as "this computer's own database". */
export const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

export const isLocalHost = (host: string): boolean => LOCAL_HOSTS.includes(host);

export const UNREADABLE_DATABASE_URL = 'DATABASE_URL is not a valid URL (check for an unencoded # or @ in the password).';

/** The connection string as a URL, or null when it can't be read. */
/**
 * The host the `pg` driver will really connect to. A `?host=` in the URL overrides the host part (pg-connection-string),
 * so `postgres://u@127.0.0.1/db?host=<hosted>` would pass a check of `url.hostname` and connect elsewhere. Every
 * local-or-hosted decision uses this, never `url.hostname`.
 */
export const databaseHost = (url: URL): string => url.searchParams.get('host') || url.hostname;

export function readDatabaseUrl(value: string): URL | null {
  return URL.canParse(value) ? new URL(value) : null;
}
