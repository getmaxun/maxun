/**
 * Validation for the optional crawl settings that change how pages are
 * discovered and processed:
 *
 * - `allowExternalLinks` (boolean, default false): follow links to other sites.
 * - `ignoreQueryParameters` (boolean, default false): URLs that differ only in
 *   their query string are one page.
 * - `concurrency` (integer, clamped to 1..10, default 3 in the engine): pages
 *   processed in parallel.
 *
 * Omitted keys are left out (the engine applies the defaults), so stored
 * configs never gain a default value they were not given.
 */
export const CRAWL_CONCURRENCY_MIN = 1;
export const CRAWL_CONCURRENCY_MAX = 10;

type CrawlOptionsResult =
  | { ok: true; value: Record<string, any> }
  | { ok: false; error: string };

/**
 * Checks the new crawl options on a crawl config and returns a copy with
 * `concurrency` clamped. `strict` (public API, SDK, MCP) rejects a
 * non-integer concurrency; otherwise (dashboard) it is rounded down.
 */
export function validateCrawlOptions(config: unknown, field = 'crawlConfig', strict = true): CrawlOptionsResult {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, error: `${field} must be an object` };
  }
  const out: Record<string, any> = { ...(config as Record<string, any>) };

  for (const key of ['allowExternalLinks', 'ignoreQueryParameters'] as const) {
    if (out[key] === undefined || out[key] === null) {
      delete out[key];
    } else if (typeof out[key] !== 'boolean') {
      return { ok: false, error: `${field}.${key} must be a boolean` };
    }
  }

  if (out.concurrency === undefined || out.concurrency === null || out.concurrency === '') {
    delete out.concurrency;
  } else {
    const raw = typeof out.concurrency === 'string' ? Number(out.concurrency.trim()) : out.concurrency;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || (strict && !Number.isInteger(raw))) {
      return {
        ok: false,
        error: `${field}.concurrency must be an integer between ${CRAWL_CONCURRENCY_MIN} and ${CRAWL_CONCURRENCY_MAX}`,
      };
    }
    out.concurrency = Math.min(CRAWL_CONCURRENCY_MAX, Math.max(CRAWL_CONCURRENCY_MIN, Math.floor(raw)));
  }

  return { ok: true, value: out };
}

/**
 * Applies {@link validateCrawlOptions} to every `crawl` action of a workflow,
 * in place. Returns an error message, or null when the workflow is valid.
 */
export function validateWorkflowCrawlOptions(workflow: unknown, strict = true): string | null {
  if (!Array.isArray(workflow)) return null;
  for (const pair of workflow) {
    if (!pair || !Array.isArray(pair.what)) continue;
    for (const action of pair.what) {
      if (action?.action !== 'crawl' || !Array.isArray(action.args) || !action.args[0]) continue;
      const result = validateCrawlOptions(action.args[0], 'crawl config', strict);
      if (!result.ok) return result.error;
      action.args[0] = result.value;
    }
  }
  return null;
}

/** Engine defaults of the options above (see maxun-core's crawl action). */
export const CRAWL_OPTION_DEFAULTS: Readonly<Record<string, unknown>> = {
  allowExternalLinks: false,
  ignoreQueryParameters: false,
  concurrency: 3,
};

/**
 * A copy of a crawl config for comparing configs only: the options above are
 * left out when omitted or at their default, so `{}` and
 * `{ allowExternalLinks: false }` compare equal. Never store the result.
 */
export function crawlConfigIdentity(config: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...config };
  for (const [key, value] of Object.entries(CRAWL_OPTION_DEFAULTS)) {
    if (out[key] === undefined || out[key] === null || out[key] === value) delete out[key];
  }
  return out;
}
