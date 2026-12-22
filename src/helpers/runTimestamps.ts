const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T/;

/**
 * Parses a run timestamp for sorting. Runs created before timestamps were stored as
 * ISO 8601 hold the server's locale string, e.g. "12/22/2026, 3:04:05 PM".
 */
export function parseRunTimestamp(value: string): Date {
  if (!value) return new Date(0);

  if (ISO_TIMESTAMP.test(value) || value.includes('PM') || value.includes('AM')) {
    return new Date(value);
  }

  return new Date(value.replace(/(\d+)\/(\d+)\//, '$2/$1/'));
}

/**
 * Formats a run timestamp in the viewer's own time zone. Older locale strings do not say
 * which time zone they are in, so they are shown as stored.
 */
export function formatRunTimestamp(value: string): string {
  return ISO_TIMESTAMP.test(value) ? new Date(value).toLocaleString() : value;
}
