const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T/;

/**
 * Parses a run timestamp for sorting. Runs created before timestamps were stored as
 * ISO 8601 hold the server's locale string, e.g. "12/22/2026, 3:04:05 PM".
 */
export function parseRunTimestamp(value: string): Date {
  if (ISO_TIMESTAMP.test(value)) return new Date(value);

  const monthFirst = (value || '').replace(/\s/g, ' ').replace(/([ap])\. ?m\./, '$1m');
  const dayFirst = monthFirst.replace(/\b(\d{1,2})\/(\d{1,2})\//, '$2/$1/');
  // Only en-US style strings have an uppercase AM or PM; "3:04:05 pm" comes from day-first locales.
  const candidates = /[AP]M/.test(monthFirst) ? [monthFirst, dayFirst] : [dayFirst, monthFirst];
  const date = candidates
    .map((candidate) => new Date(candidate))
    .find((candidate) => !Number.isNaN(candidate.getTime()));

  return date ?? new Date(0);
}

/**
 * Formats a run timestamp in the viewer's own time zone. Older locale strings do not say
 * which time zone they are in, so they are shown as stored.
 */
export function formatRunTimestamp(value: string): string {
  return ISO_TIMESTAMP.test(value) ? new Date(value).toLocaleString() : value;
}
