/**
 * Scrape options: per-page settings for scrape robots, and (without `mobile`)
 * for every page a crawl or search (scrape mode) robot visits.
 *
 * - `validateScrapeOptions` checks what callers send. Unknown keys: the public
 *   APIs (SDK, v1 API, MCP) reject them with a 400 listing the allowed keys
 *   (`unknownKeys: 'reject'`); the dashboard routes drop them silently
 *   (`unknownKeys: 'strip'`) so older frontends keep working.
 * - `readScrapeOptions` is the runtime safety net for stored robots: it
 *   keeps what is valid and drops anything else.
 * - `applyTagFilters` applies includeTags / excludeTags to captured HTML.
 *
 * maxun-core keeps its own copy of the normalizer for crawl and search pages.
 */
import * as cheerio from 'cheerio';

export type UnknownKeyMode = 'reject' | 'strip';

export interface ValidationOptions {
  unknownKeys: UnknownKeyMode;
  /**
   * Skip the per-page wait budget check (validateConfigScrapeOptions /
   * validateWorkflowScrapeOptions). Update routes set it because they patch
   * limits afterwards, then call checkWorkflowPageWaitBudget on the result.
   */
  skipWaitBudget?: boolean;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; field?: string; allowedKeys?: string[] };

/** Response body for a failed validation: `{ error, field?, allowedKeys? }`. */
export const validationErrorBody = (result: { error: string; field?: string; allowedKeys?: string[] }) => ({
  error: result.error,
  ...(result.field ? { field: result.field } : {}),
  ...(result.allowedKeys ? { allowedKeys: result.allowedKeys } : {}),
});

// ScrapeOptions
// ---------------------------------------------------------------------------

export interface ScrapeOptions {
  onlyMainContent?: boolean;
  waitFor?: number;
  waitForSelector?: string;
  timeout?: number;
  includeTags?: string[];
  excludeTags?: string[];
  headers?: Record<string, string>;
  cookies?: Array<{ name: string; value: string; domain?: string; path?: string }>;
  mobile?: boolean;
  blockAds?: boolean;
}

/** Keys accepted on a scrape robot's `scrapeOptions`. */
export const SCRAPE_OPTION_KEYS = [
  'onlyMainContent', 'waitFor', 'waitForSelector', 'timeout', 'includeTags', 'excludeTags',
  'headers', 'cookies', 'mobile', 'blockAds',
] as const;

/** Keys accepted on `crawlConfig.scrapeOptions` and `searchConfig.scrapeOptions` (no `mobile`). */
export const PAGE_SCRAPE_OPTION_KEYS = [
  'onlyMainContent', 'waitFor', 'waitForSelector', 'timeout', 'includeTags', 'excludeTags',
  'headers', 'cookies', 'blockAds',
] as const;

export const SCRAPE_OPTION_LIMITS = {
  waitForMax: 60000,
  timeoutMin: 1000,
  timeoutMax: 120000,
  selectorMaxLength: 500,
  tagsMax: 50,
  headersMax: 50,
  headerValueMaxLength: 4096,
  cookiesMax: 100,
};

const DISALLOWED_HEADERS = ['host', 'content-length', 'cookie'];
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/**
 * `__proto__` is a valid header token but cannot be stored as an own key of an
 * ordinary object (assigning it changes the prototype instead), so it would be
 * dropped silently. It is rejected here, in the dashboard form and by the
 * engine's normalizer alike.
 */
export const RESERVED_HEADER_NAMES = ['__proto__'];

/** Run time limit for workflow interpretation (worker, scheduler, recorder). */
export const INTERPRETATION_TIMEOUT_MS = 600000;

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const fail = (error: string, field?: string, allowedKeys?: string[]): { ok: false; error: string; field?: string; allowedKeys?: string[] } =>
  ({ ok: false, error, ...(field ? { field } : {}), ...(allowedKeys ? { allowedKeys } : {}) });

/** Keys of `input` that are not in `allowed`. */
export const findUnknownKeys = (input: Record<string, any>, allowed: readonly string[]): string[] =>
  Object.keys(input).filter((key) => !allowed.includes(key));

/**
 * Applies the unknown-key policy. Returns an error in reject mode, otherwise
 * a copy of `input` holding only the allowed keys.
 */
const pickAllowed = (
  input: Record<string, any>,
  allowed: readonly string[],
  field: string,
  mode: UnknownKeyMode,
): ValidationResult<Record<string, any>> => {
  const unknown = findUnknownKeys(input, allowed);
  if (unknown.length && mode === 'reject') {
    return fail(`Unknown ${field} key(s): ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}`, field, [...allowed]);
  }
  const picked: Record<string, any> = {};
  for (const key of allowed) {
    if (input[key] !== undefined) picked[key] = input[key];
  }
  return { ok: true, value: picked };
};

/** Integers, also accepting integer strings ("50") as older clients send. */
const toInteger = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
};

const validateStringList = (
  value: unknown,
  field: string,
  max: number,
  maxLength: number,
): ValidationResult<string[]> => {
  if (!Array.isArray(value)) return fail(`${field} must be an array of strings`, field);
  if (value.length > max) return fail(`${field} accepts at most ${max} entries`, field);
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string' || !value[i].trim()) return fail(`${field}[${i}] must be a non-empty string`, field);
    if (value[i].length > maxLength) return fail(`${field}[${i}] must be at most ${maxLength} characters`, field);
  }
  return { ok: true, value: value.map((entry: string) => entry.trim()) };
};

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

/**
 * Validates ScrapeOptions. `scope: 'page'` is the subset crawl and search accept.
 * Returns `value: undefined` when the input is absent, null or empty.
 */
export const validateScrapeOptions = (
  input: unknown,
  options: ValidationOptions & { field?: string; scope?: 'scrape' | 'page' },
): ValidationResult<ScrapeOptions | undefined> => {
  const field = options.field || 'scrapeOptions';
  if (input === undefined || input === null) return { ok: true, value: undefined };
  if (!isPlainObject(input)) return fail(`${field} must be an object`, field);

  const allowed = options.scope === 'page' ? PAGE_SCRAPE_OPTION_KEYS : SCRAPE_OPTION_KEYS;
  const picked = pickAllowed(input, allowed, field, options.unknownKeys);
  if (!picked.ok) return picked;
  const source = picked.value;
  const out: ScrapeOptions = {};
  const L = SCRAPE_OPTION_LIMITS;

  for (const key of ['onlyMainContent', 'mobile', 'blockAds'] as const) {
    if (source[key] === undefined) continue;
    if (typeof source[key] !== 'boolean') return fail(`${field}.${key} must be a boolean`, `${field}.${key}`);
    out[key] = source[key];
  }

  if (source.waitFor !== undefined) {
    const waitFor = toInteger(source.waitFor);
    if (waitFor === null || waitFor < 0 || waitFor > L.waitForMax) {
      return fail(`${field}.waitFor must be an integer between 0 and ${L.waitForMax} (milliseconds)`, `${field}.waitFor`);
    }
    out.waitFor = waitFor;
  }

  if (source.timeout !== undefined) {
    const timeout = toInteger(source.timeout);
    if (timeout === null || timeout < L.timeoutMin || timeout > L.timeoutMax) {
      return fail(`${field}.timeout must be an integer between ${L.timeoutMin} and ${L.timeoutMax} (milliseconds)`, `${field}.timeout`);
    }
    out.timeout = timeout;
  }

  if (source.waitForSelector !== undefined) {
    if (typeof source.waitForSelector !== 'string' || source.waitForSelector.length > L.selectorMaxLength) {
      return fail(`${field}.waitForSelector must be a string of at most ${L.selectorMaxLength} characters`, `${field}.waitForSelector`);
    }
    if (source.waitForSelector.trim()) out.waitForSelector = source.waitForSelector.trim();
  }

  for (const key of ['includeTags', 'excludeTags'] as const) {
    if (source[key] === undefined) continue;
    const tags = validateStringList(source[key], `${field}.${key}`, L.tagsMax, L.selectorMaxLength);
    if (!tags.ok) return tags;
    if (tags.value.length) out[key] = tags.value;
  }

  if (source.headers !== undefined) {
    if (!isPlainObject(source.headers)) return fail(`${field}.headers must be an object of header names to string values`, `${field}.headers`);
    const entries = Object.entries(source.headers);
    if (entries.length > L.headersMax) return fail(`${field}.headers accepts at most ${L.headersMax} headers`, `${field}.headers`);
    const headers: Record<string, string> = {};
    for (const [name, value] of entries) {
      if (!HEADER_NAME_PATTERN.test(name)) return fail(`${field}.headers has an invalid header name "${name}"`, `${field}.headers`);
      if (RESERVED_HEADER_NAMES.includes(name)) return fail(`${field}.headers cannot use the header name "${name}"`, `${field}.headers`);
      if (DISALLOWED_HEADERS.includes(name.toLowerCase())) {
        return fail(`${field}.headers cannot set ${name}${name.toLowerCase() === 'cookie' ? ' (use cookies instead)' : ''}`, `${field}.headers`);
      }
      if (typeof value !== 'string' || value.length > L.headerValueMaxLength || /[\r\n]/.test(value)) {
        return fail(`${field}.headers.${name} must be a single-line string of at most ${L.headerValueMaxLength} characters`, `${field}.headers`);
      }
      if (Object.keys(headers).some(existing => existing.toLowerCase() === name.toLowerCase())) {
        return fail(`${field}.headers sets ${name} more than once (header names are case-insensitive)`, `${field}.headers`);
      }
      headers[name] = value;
    }
    if (entries.length) out.headers = headers;
  }

  if (source.cookies !== undefined) {
    if (!Array.isArray(source.cookies)) return fail(`${field}.cookies must be an array`, `${field}.cookies`);
    if (source.cookies.length > L.cookiesMax) return fail(`${field}.cookies accepts at most ${L.cookiesMax} cookies`, `${field}.cookies`);
    const cookies: NonNullable<ScrapeOptions['cookies']> = [];
    for (let i = 0; i < source.cookies.length; i++) {
      const cookie = source.cookies[i];
      const at = `${field}.cookies[${i}]`;
      if (!isPlainObject(cookie)) return fail(`${at} must be an object`, `${field}.cookies`);
      if (typeof cookie.name !== 'string' || !cookie.name.trim()) return fail(`${at}.name must be a non-empty string`, `${field}.cookies`);
      if (typeof cookie.value !== 'string') return fail(`${at}.value must be a string`, `${field}.cookies`);
      if (cookie.value.length > L.headerValueMaxLength) return fail(`${at}.value must be at most ${L.headerValueMaxLength} characters`, `${field}.cookies`);
      for (const optional of ['domain', 'path'] as const) {
        if (cookie[optional] !== undefined && cookie[optional] !== null && (typeof cookie[optional] !== 'string' || cookie[optional].length > 500)) {
          return fail(`${at}.${optional} must be a string`, `${field}.cookies`);
        }
      }
      cookies.push({
        name: cookie.name.trim(),
        value: cookie.value,
        ...(typeof cookie.domain === 'string' && cookie.domain.trim() ? { domain: cookie.domain.trim() } : {}),
        ...(typeof cookie.path === 'string' && cookie.path.trim() ? { path: cookie.path.trim() } : {}),
      });
    }
    if (cookies.length) out.cookies = cookies;
  }

  return { ok: true, value: Object.keys(out).length ? out : undefined };
};

// ---------------------------------------------------------------------------
// Runtime helpers
// ---------------------------------------------------------------------------

/**
 * Stored options as the runtime uses them. Options that fail validation are
 * dropped (default behaviour) rather than failing the run.
 */
export const readScrapeOptions = (raw: unknown, scope: 'scrape' | 'page' = 'scrape'): ScrapeOptions => {
  if (!isPlainObject(raw)) return {};
  const strict = validateScrapeOptions(raw, { unknownKeys: 'strip', scope });
  if (strict.ok) return strict.value || {};
  // One bad option should not discard the rest: validate each key on its own.
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(raw)) {
    const single = validateScrapeOptions({ [key]: value }, { unknownKeys: 'strip', scope });
    if (single.ok && single.value) Object.assign(out, single.value);
  }
  return out as ScrapeOptions;
};

/** Options that only take effect on a fresh navigation (request-level settings). */
export const scrapeOptionsNeedNavigation = (opts: ScrapeOptions): boolean =>
  !!(opts.headers || opts.cookies || opts.mobile || opts.blockAds);

export const MOBILE_VIEWPORT = { width: 390, height: 844 };
export const MOBILE_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

/**
 * Hosts of common ad networks, ad servers and trackers. A request is blocked
 * when its host is one of these or a subdomain of one.
 */
const AD_HOSTS = [
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'googletagservices.com',
  'google-analytics.com', 'googletagmanager.com', 'adservice.google.com', 'pagead2.googlesyndication.com',
  'adnxs.com', 'adsrvr.org', 'advertising.com', 'amazon-adsystem.com', 'adform.net', 'adroll.com',
  'casalemedia.com', 'criteo.com', 'criteo.net', 'openx.net', 'pubmatic.com', 'rubiconproject.com',
  'smartadserver.com', 'taboola.com', 'outbrain.com', 'revcontent.com', 'mgid.com', 'yieldmo.com',
  'teads.tv', 'sharethrough.com', 'triplelift.com', '33across.com', 'indexww.com', 'lijit.com',
  'media.net', 'contextweb.com', 'bidswitch.net', 'moatads.com', 'adsafeprotected.com', 'doubleverify.com',
  'scorecardresearch.com', 'quantserve.com', 'quantcount.com', 'chartbeat.com', 'chartbeat.net',
  'hotjar.com', 'mouseflow.com', 'fullstory.com', 'crazyegg.com', 'clarity.ms', 'mixpanel.com',
  'segment.io', 'segment.com', 'amplitude.com', 'heap.io', 'heapanalytics.com', 'newrelic.com', 'nr-data.net',
  'facebook.net', 'connect.facebook.net', 'ads-twitter.com', 'analytics.twitter.com', 'ads.linkedin.com',
  'snap.licdn.com', 'bat.bing.com', 'ads.yahoo.com', 'analytics.yahoo.com', 'yandex.ru', 'mc.yandex.ru',
  'zedo.com', 'serving-sys.com', 'eyeblaster.com', 'flashtalking.com', 'adtechus.com', 'demdex.net',
  'omtrdc.net', 'everesttech.net', 'krxd.net', 'bluekai.com', 'exelator.com', 'rlcdn.com', 'tapad.com',
  'agkn.com', 'adition.com', 'zemanta.com', 'popads.net', 'popcash.net', 'propellerads.com',
  'adcash.com', 'exoclick.com', 'juicyads.com', 'trafficjunky.net', 'hotjar.io', 'optimizely.com',
  'branch.io', 'app.link', 'onesignal.com', 'pushcrew.com', 'tiqcdn.com', 'cdn.krxd.net',
];
const AD_HOST_SET = new Set(AD_HOSTS);

export function isAdHost(hostname: string): boolean {
  let host = (hostname || '').toLowerCase().replace(/\.$/, '');
  while (host.includes('.')) {
    if (AD_HOST_SET.has(host)) return true;
    host = host.slice(host.indexOf('.') + 1);
  }
  return false;
}

/**
 * Applies include/exclude CSS selectors to captured HTML. Exclusions are
 * removed first; when include selectors are given, only the outermost matching
 * elements are kept (in document order). An invalid selector is skipped and
 * reported through `onWarn`. With no selectors the HTML is returned unchanged.
 */
export function applyTagFilters(
  html: string,
  includeTags?: string[] | null,
  excludeTags?: string[] | null,
  onWarn?: (message: string) => void,
): string {
  const usable = (list?: string[] | null) =>
    (Array.isArray(list) ? list : []).filter((s): s is string => typeof s === 'string' && s.trim() !== '');
  const include = usable(includeTags);
  const exclude = usable(excludeTags);
  if (!html || (include.length === 0 && exclude.length === 0)) return html;

  try {
    const $ = cheerio.load(html);
    const select = (selector: string, kind: string) => {
      try {
        return $(selector);
      } catch (err: any) {
        onWarn?.(`Ignoring invalid ${kind} selector "${selector}": ${err?.message || err}`);
        return null;
      }
    };

    for (const selector of exclude) select(selector, 'excludeTags')?.remove();

    if (include.length === 0) return $.html();

    const matched = new Set<any>();
    for (const selector of include) {
      select(selector, 'includeTags')?.each((_i, el) => { matched.add(el); });
    }
    if (matched.size === 0) {
      onWarn?.('includeTags matched no elements; output is empty');
      return '';
    }
    const kept: string[] = [];
    $('*').each((_i, el) => {
      if (!matched.has(el)) return;
      // A match inside another match is already part of the outer one.
      if ($(el).parents().toArray().some((p) => matched.has(p))) return;
      kept.push($.html(el));
    });
    return kept.join('\n');
  } catch (err: any) {
    onWarn?.(`Tag filtering failed: ${err?.message || err}`);
    return html;
  }
}

/** The page scrape options stored on a crawl or search robot's workflow action. */
export const getWorkflowPageScrapeOptions = (workflow: any, actionName: 'crawl' | 'search'): ScrapeOptions => {
  const pairs = Array.isArray(workflow) ? workflow : [];
  for (const pair of pairs) {
    for (const action of pair?.what || []) {
      if (action?.action === actionName && Array.isArray(action.args) && isPlainObject(action.args[0])) {
        return readScrapeOptions(action.args[0].scrapeOptions, 'page');
      }
    }
  }
  return {};
};

/** Sequential navigations one conversion can make: goto, fallback goto, 5xx retry. */
const SCRAPE_NAVIGATION_ATTEMPTS = 3;
/** Pause before the 5xx retry (markdownify/scrape.ts). */
const SCRAPE_RETRY_DELAY_MS = 2500;
/**
 * Fixed waits after navigation: the page-ready idle / network wait (up to
 * ~13s), overlay dismissal, the screenshot image wait (5s) and the capture.
 */
const SCRAPE_SETTLE_ALLOWANCE_MS = 30000;
const SCRAPE_MIN_BUDGET_MS = 120000;

/**
 * Time budget for one scrape-robot format conversion. Covers the worst case
 * run one after another: every navigation attempt using the full `timeout`
 * plus the retry pause, a `waitForSelector` that never matches (it waits the
 * same `timeout`), `waitFor`, and the fixed settle waits. Never below 120s.
 */
export const scrapeTimeoutBudget = (options: ScrapeOptions): number => {
  const timeout = options.timeout ?? 30000;
  return Math.max(
    SCRAPE_MIN_BUDGET_MS,
    SCRAPE_NAVIGATION_ATTEMPTS * timeout
      + SCRAPE_RETRY_DELAY_MS
      + (options.waitForSelector ? timeout : 0)
      + (options.waitFor ?? 0)
      + SCRAPE_SETTLE_ALLOWANCE_MS,
  );
};

/**
 * Pages a crawl / search config can open one after another, each waiting
 * `waitFor`: the crawl `limit`, or the search `limit` unless it only
 * discovers (no result pages). Unparseable limits count as one page.
 */
const pagesWaitedOn = (config: Record<string, any>, field: string): number => {
  if (field === 'searchConfig') {
    // The engine opens result pages unless the mode is explicitly discover;
    // the SDK switches a search with output formats to scrape mode.
    const scrapes = config.mode !== 'discover'
      || (Array.isArray(config.outputFormats) && config.outputFormats.length > 0);
    if (!scrapes) return 0;
  }
  // As the engine counts: it keeps opening pages while fewer than `limit`
  // succeeded, so a fractional limit such as 10.5 allows 11.
  const raw = typeof config.limit === 'string' && config.limit.trim() !== '' ? Number(config.limit) : config.limit;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : 1;
};

/**
 * Rejects a crawl / search config whose explicit per-page waits alone
 * (`waitFor` × pages) cannot finish within the interpretation time limit:
 * such a run always fails with a timeout instead of returning output.
 */
export const checkPageWaitBudget = (
  config: unknown,
  field: string,
): { ok: true } | { ok: false; error: string; field?: string } => {
  if (!isPlainObject(config) || !isPlainObject(config.scrapeOptions)) return { ok: true };
  const waitFor = toInteger(config.scrapeOptions.waitFor);
  if (waitFor === null || waitFor <= 0) return { ok: true };
  const pages = pagesWaitedOn(config, field);
  const total = waitFor * pages;
  if (total < INTERPRETATION_TIMEOUT_MS) return { ok: true };
  return fail(
    `${field}.scrapeOptions.waitFor (${waitFor} ms) on up to ${pages} pages waits ${total / 1000}s in total, `
    + `which does not fit in the ${INTERPRETATION_TIMEOUT_MS / 1000}s run time limit. `
    + `Lower waitFor or limit so that waitFor × limit stays under ${INTERPRETATION_TIMEOUT_MS} ms.`,
    `${field}.scrapeOptions.waitFor`,
  );
};

/**
 * Applies checkPageWaitBudget to every crawl and search action of a workflow
 * (for updates that change limits without re-sending the options).
 */
export const checkWorkflowPageWaitBudget = (
  workflow: unknown,
): { ok: true } | { ok: false; error: string; field?: string } => {
  if (!Array.isArray(workflow)) return { ok: true };
  for (const pair of workflow) {
    for (const action of (isPlainObject(pair) && Array.isArray(pair.what) ? pair.what : [])) {
      if ((action?.action === 'crawl' || action?.action === 'search') && Array.isArray(action.args)) {
        const check = checkPageWaitBudget(action.args[0], action.action === 'crawl' ? 'crawlConfig' : 'searchConfig');
        if (!check.ok) return check;
      }
    }
  }
  return { ok: true };
};

/**
 * The scrape options of a robot: `recording_meta.scrapeOptions` for scrape
 * robots, the crawl / search action config for crawl and search robots.
 */
export const getRobotScrapeOptions = (robot: any): ScrapeOptions => {
  const type = robot?.recording_meta?.type;
  if (type === 'scrape') return readScrapeOptions(robot?.recording_meta?.scrapeOptions, 'scrape');
  if (type === 'crawl' || type === 'search') return getWorkflowPageScrapeOptions(robot?.recording?.workflow, type);
  return {};
};

/**
 * Validates `config.scrapeOptions` on a crawl or search config (the page
 * subset, without `mobile`). Returns a copy of the config holding the
 * normalized options, or without the key when they are empty.
 */
export const validateConfigScrapeOptions = <T>(
  config: T,
  field: string,
  options: ValidationOptions,
): ValidationResult<T> => {
  if (!isPlainObject(config) || !('scrapeOptions' in config)) return { ok: true, value: config };
  const result = validateScrapeOptions(config.scrapeOptions, { ...options, field: `${field}.scrapeOptions`, scope: 'page' });
  if (!result.ok) return result;
  const { scrapeOptions: _omit, ...rest } = config as Record<string, any>;
  const value = result.value ? { ...rest, scrapeOptions: result.value } : rest;
  if (!options.skipWaitBudget) {
    const budget = checkPageWaitBudget(value, field);
    if (!budget.ok) return budget;
  }
  return { ok: true, value: value as T };
};

/**
 * Validates the scrape options of every crawl and search action in a
 * workflow. Returns a copy of the workflow with normalized options.
 */
export const validateWorkflowScrapeOptions = (
  workflow: unknown,
  options: ValidationOptions,
): ValidationResult<any[]> => {
  if (!Array.isArray(workflow)) return { ok: true, value: workflow as any };
  const out: any[] = [];
  for (const pair of workflow) {
    if (!isPlainObject(pair) || !Array.isArray(pair.what)) {
      out.push(pair);
      continue;
    }
    const what: any[] = [];
    for (const action of pair.what) {
      if ((action?.action === 'crawl' || action?.action === 'search') && action.args !== undefined && !Array.isArray(action.args)) {
        const field = action.action === 'crawl' ? 'crawlConfig' : 'searchConfig';
        return fail(`The ${action.action} action's args must be an array holding the ${field}`, `${action.action}.args`);
      }
      if ((action?.action === 'crawl' || action?.action === 'search') && isPlainObject(action.args?.[0])) {
        const field = action.action === 'crawl' ? 'crawlConfig' : 'searchConfig';
        const config = validateConfigScrapeOptions(action.args[0], field, options);
        if (!config.ok) return config;
        what.push({ ...action, args: [config.value, ...action.args.slice(1)] });
      } else {
        what.push(action);
      }
    }
    out.push({ ...pair, what });
  }
  return { ok: true, value: out };
};
