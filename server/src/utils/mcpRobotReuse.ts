/**
 * Naming and reuse rules for the robots the MCP one-shot tools (scrape, crawl,
 * search) create. Pure helpers, kept out of mcp-worker.ts so they can be
 * tested without starting the worker.
 */
import { createHash } from 'crypto';

/**
 * Robot name: the target plus a short hash of the configuration. Calling a
 * tool again with the same configuration reuses the robot. Callers hash the
 * configuration as it will be stored (scrape options normalized, empty options
 * left out) and keys are hashed in sorted order, so equivalent calls get the
 * same name.
 */
/**
 * JSON with object keys sorted at every level (array order kept, undefined
 * values left out as JSON.stringify does), so key order never changes a hash.
 */
export const canonicalJson = (value: unknown): string => {
  const sortKeys = (v: any): any => Array.isArray(v) ? v.map(sortKeys)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, sortKeys(v[k])]))
      : v;
  return JSON.stringify(sortKeys(value)) ?? 'null';
};

export const robotNameFor = (label: string, target: string, config: unknown): string => {
  const hash = createHash('sha256').update(canonicalJson(config)).digest('hex').substring(0, 8);
  const shortTarget = target.length > 80 ? `${target.substring(0, 77)}...` : target;
  return `MCP ${label}: ${shortTarget} [${hash}]`;
};

/** Empty lists / objects are dropped when options are stored. */
const isEmpty = (v: any) =>
  v === undefined || (Array.isArray(v) ? v.length === 0 : !!v && typeof v === 'object' && Object.keys(v).length === 0);

/** Sorted keys, empty values dropped. */
const sortDeep = (v: any): any => Array.isArray(v) ? v.map(sortDeep)
  : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().filter(k => !isEmpty(v[k])).map(k => [k, sortDeep(v[k])]))
    : v;

const canonical = (v: any) => JSON.stringify(v == null || isEmpty(v) ? null : sortDeep(v));

/** Whether two stored / requested scrape option objects are equivalent. */
export const sameScrapeOptions = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/**
 * Why an existing search robot cannot serve a request, or null when it can.
 * Page options only take effect in scrape mode, so they are compared only when
 * both the stored and the requested search scrape; a different mode is a
 * conflict of its own.
 */
export const searchReuseConflict = (
  stored: { mode?: unknown; scrapeOptions?: unknown } | undefined | null,
  requested: { mode: string; scrapeOptions?: unknown },
): string | null => {
  if (!stored) return 'it has no search step';
  // As the engine reads it: only an explicit discover mode skips the result pages.
  const storedMode = stored.mode === 'discover' ? 'discover' : 'scrape';
  if (storedMode !== requested.mode) return `it searches in ${storedMode} mode, not ${requested.mode} mode`;
  if (requested.mode === 'scrape' && !sameScrapeOptions(stored.scrapeOptions, requested.scrapeOptions)) {
    return 'it has different scrape options';
  }
  return null;
};
