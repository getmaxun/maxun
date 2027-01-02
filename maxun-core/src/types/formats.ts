export const OUTPUT_FORMAT_OPTIONS = [
  'markdown',
  'html',
  'rawHtml',
  'text',
  'links',
  'summary',
  'json',
  'screenshot-visible',
  'screenshot-fullpage',
] as const;

export type OutputFormat = (typeof OUTPUT_FORMAT_OPTIONS)[number];

/**
 * Formats that require a full browser render of the page.
 * Used to decide whether the interpreter needs to keep a live browser page open.
 * 'links' is excluded — link extraction is lightweight and does not need rendering.
 */
export const HEAVY_RENDER_FORMATS: readonly OutputFormat[] = [
  'markdown',
  'html',
  'rawHtml',
  'text',
  'summary',
  'json',
  'screenshot-visible',
  'screenshot-fullpage',
];

/** A cookie set on the browser context before the page loads. */
export interface ScrapeCookie {
  name: string;
  value: string;
  /** Defaults to the target URL's host. */
  domain?: string;
  path?: string;
}

/**
 * Per-page scrape options. Omitted options keep the default behaviour.
 * Crawl and search (scrape mode) robots take every option except `mobile`.
 */
export interface ScrapeOptions {
  /** Default true. false keeps the whole page (nav, header, footer) in markdown. */
  onlyMainContent?: boolean;
  /** Extra milliseconds to wait after the page is ready (0..60000). */
  waitFor?: number;
  /** CSS selector to wait for before capturing. */
  waitForSelector?: string;
  /** Navigation timeout in milliseconds (1000..120000, default 30000). */
  timeout?: number;
  /** CSS selectors; when set, only matching elements are kept for html/markdown. */
  includeTags?: string[];
  /** CSS selectors removed before html/markdown. */
  excludeTags?: string[];
  /** Extra HTTP request headers (Host, Content-Length and Cookie are not allowed). */
  headers?: Record<string, string>;
  cookies?: ScrapeCookie[];
  /** Mobile viewport (390x844) and user agent. Scrape robots only. */
  mobile?: boolean;
  /** Abort requests to common ad and tracker hosts. */
  blockAds?: boolean;
}

/** The scrape options crawl and search robots accept for every page. */
export type PageScrapeOptions = Omit<ScrapeOptions, 'mobile'>;
