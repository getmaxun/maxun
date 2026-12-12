/**
 * Pure helpers for per-page scrape options (crawl and search-scrape pages).
 * No I/O; the Interpreter applies the result to Playwright pages.
 */
import { ScrapeOptions } from '../types/formats';

export const MOBILE_VIEWPORT = { width: 390, height: 844 };
export const MOBILE_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

const MAX_SELECTORS = 50;
const MAX_SELECTOR_LENGTH = 500;
const MAX_HEADERS = 50;
const MAX_HEADER_VALUE_LENGTH = 4096;
const MAX_COOKIES = 100;
/** Set by the browser or by the `cookies` option, never by `headers`. */
const DISALLOWED_HEADERS = new Set(['host', 'content-length', 'cookie']);
/**
 * `__proto__` is a valid header token but cannot be stored as an own key of an
 * ordinary object, so it is refused everywhere (server, dashboard, here).
 */
const RESERVED_HEADER_NAMES = new Set(['__proto__']);

const clampNumber = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : undefined;

const selectorList = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .filter((s): s is string => typeof s === 'string')
    .map(s => s.trim())
    .filter(s => s !== '' && s.length <= MAX_SELECTOR_LENGTH)
    .slice(0, MAX_SELECTORS);
  return list.length > 0 ? list : undefined;
};

/**
 * Keeps only well-formed options within the contract's bounds; anything
 * malformed is dropped so it falls back to the default behaviour. The API
 * validates too — this is the engine's own safety net. `allowMobile` is false
 * for crawl and search, which take the subset without `mobile`.
 */
export function normalizeScrapeOptions(raw: unknown, allowMobile: boolean = true): ScrapeOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const input = raw as Record<string, any>;
  const out: ScrapeOptions = {};

  if (typeof input.onlyMainContent === 'boolean') out.onlyMainContent = input.onlyMainContent;

  const waitFor = clampNumber(input.waitFor, 0, 60000);
  if (waitFor !== undefined && waitFor > 0) out.waitFor = waitFor;

  if (typeof input.waitForSelector === 'string' && input.waitForSelector.trim() !== ''
    && input.waitForSelector.trim().length <= MAX_SELECTOR_LENGTH) {
    out.waitForSelector = input.waitForSelector.trim();
  }

  const timeout = clampNumber(input.timeout, 1000, 120000);
  if (timeout !== undefined) out.timeout = timeout;

  const includeTags = selectorList(input.includeTags);
  if (includeTags) out.includeTags = includeTags;
  const excludeTags = selectorList(input.excludeTags);
  if (excludeTags) out.excludeTags = excludeTags;

  if (input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)) {
    const headers: Record<string, string> = {};
    let count = 0;
    for (const [name, value] of Object.entries(input.headers)) {
      if (count >= MAX_HEADERS) break;
      if (typeof value !== 'string' || value.length > MAX_HEADER_VALUE_LENGTH) continue;
      const key = name.trim();
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || DISALLOWED_HEADERS.has(key.toLowerCase())
        || RESERVED_HEADER_NAMES.has(key)) continue;
      headers[key] = value;
      count++;
    }
    if (count > 0) out.headers = headers;
  }

  if (Array.isArray(input.cookies)) {
    const cookies = input.cookies
      .filter((c: any) => c && typeof c === 'object' && typeof c.name === 'string' && c.name.trim() !== '' && typeof c.value === 'string')
      .slice(0, MAX_COOKIES)
      .map((c: any) => ({
        name: c.name.trim(),
        value: c.value,
        ...(typeof c.domain === 'string' && c.domain.trim() ? { domain: c.domain.trim() } : {}),
        ...(typeof c.path === 'string' && c.path.trim() ? { path: c.path.trim() } : {}),
      }));
    if (cookies.length > 0) out.cookies = cookies;
  }

  if (allowMobile && input.mobile === true) out.mobile = true;
  if (input.blockAds === true) out.blockAds = true;

  return out;
}

/** Options that only take effect on a fresh navigation (request-level settings). */
export function scrapeOptionsNeedNavigation(opts: ScrapeOptions): boolean {
  return !!(opts.headers || opts.cookies || opts.mobile || opts.blockAds);
}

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
