/**
 * What an error may show in a log line. Logs leave Kartha (Netlify keeps them), so they carry no phone
 * number, name or message text from a request or a database row.
 */

/** Anything that looks like a phone number: 8 or more digits, with spaces, dashes or brackets between. */
const PHONE_LIKE = /\+?\d[\d ()-]{6,}\d/g;

/**
 * An error as a log line may show it. A database error by its code and the table, column or constraint it
 * names: never its message or detail, which can quote a row's values (a phone number). Any other error by
 * its name and message, with anything like a phone number masked, cut short. With `frames`, that many
 * lines of an ordinary error's stack follow (masked the same way), so an unexpected failure can still be
 * traced; a database error never shows its stack, whose first line repeats the message.
 */
export function loggableError(error: unknown, options: { frames?: number } = {}): string {
  if (!(error instanceof Error)) return 'not an Error';
  const db = error as Error & { code?: unknown; severity?: unknown; table?: unknown; column?: unknown; constraint?: unknown };
  if (typeof db.severity === 'string' && typeof db.code === 'string') {
    const names = [db.table, db.column, db.constraint].filter((name): name is string => typeof name === 'string' && name !== '').map((name) => name.slice(0, 63));
    return `database error ${db.code.slice(0, 5)}${names.length ? ` (${names.join(', ')})` : ''}`;
  }
  const line = `${error.name}: ${error.message}`.replace(PHONE_LIKE, '[number]').slice(0, 160);
  if (!options.frames || typeof error.stack !== 'string') return line;
  const frames = error.stack
    .split('\n')
    .filter((frame) => /^\s+at /.test(frame))
    .slice(0, options.frames)
    .map((frame) => frame.trim().replace(PHONE_LIKE, '[number]').slice(0, 200));
  return frames.length ? `${line}\n    ${frames.join('\n    ')}` : line;
}
