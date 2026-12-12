/**
 * Per-page scrape options shared by scrape robots (`scrapeOptions`), crawl
 * robots (`crawlConfig.scrapeOptions`) and search robots in scrape mode
 * (`searchConfig.scrapeOptions`). Every field is optional; an omitted field
 * keeps the default behaviour, so only fields the user set are sent.
 */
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

/** The subset crawl and search robots take for every page (no `mobile`). */
export type PageScrapeOptions = Omit<ScrapeOptions, 'mobile'>;

/** Limits mirrored from the server-side validator. */
export const SCRAPE_OPTION_LIMITS = {
  waitForMin: 0,
  waitForMax: 60000,
  timeoutMin: 1000,
  timeoutMax: 120000,
  selectorMaxLength: 500,
  maxTags: 50,
  maxHeaders: 50,
  headerValueMaxLength: 4096,
  maxCookies: 100,
} as const;

/** Headers the server rejects (Cookie must go through the cookies list). */
export const DISALLOWED_HEADERS = ['host', 'content-length', 'cookie'];

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/**
 * Header names the server rejects: `__proto__` is a valid token but cannot be
 * stored as an own key of an ordinary object, so it would be dropped silently.
 */
export const RESERVED_HEADER_NAMES = ['__proto__'];

export interface HeaderRow { key: string; value: string }
export interface CookieRow { name: string; value: string; domain: string; path?: string }

/** Editable form state (numbers kept as strings so fields can be blank). */
export interface ScrapeOptionsForm {
  onlyMainContent: boolean;
  waitFor: string;
  waitForSelector: string;
  timeout: string;
  includeTags: string[];
  excludeTags: string[];
  headers: HeaderRow[];
  cookies: CookieRow[];
  mobile: boolean;
  blockAds: boolean;
}

export const EMPTY_SCRAPE_OPTIONS_FORM: ScrapeOptionsForm = {
  onlyMainContent: true,
  waitFor: '',
  waitForSelector: '',
  timeout: '',
  includeTags: [],
  excludeTags: [],
  headers: [],
  cookies: [],
  mobile: false,
  blockAds: false,
};

/** Builds form state from a stored config (edit page). Unknown/invalid values are ignored. */
export const scrapeOptionsToForm = (options?: ScrapeOptions | null): ScrapeOptionsForm => {
  if (!options || typeof options !== 'object') return { ...EMPTY_SCRAPE_OPTIONS_FORM };
  return {
    onlyMainContent: options.onlyMainContent !== false,
    waitFor: typeof options.waitFor === 'number' ? String(options.waitFor) : '',
    waitForSelector: typeof options.waitForSelector === 'string' ? options.waitForSelector : '',
    timeout: typeof options.timeout === 'number' ? String(options.timeout) : '',
    includeTags: Array.isArray(options.includeTags) ? options.includeTags.filter((t) => typeof t === 'string') : [],
    excludeTags: Array.isArray(options.excludeTags) ? options.excludeTags.filter((t) => typeof t === 'string') : [],
    headers: options.headers && typeof options.headers === 'object'
      ? Object.entries(options.headers).map(([key, value]) => ({ key, value: String(value ?? '') }))
      : [],
    cookies: Array.isArray(options.cookies)
      ? options.cookies.map((c) => ({ name: c?.name ?? '', value: c?.value ?? '', domain: c?.domain ?? '', ...(c?.path ? { path: c.path } : {}) }))
      : [],
    mobile: options.mobile === true,
    blockAds: options.blockAds === true,
  };
};

const parseIntStrict = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return parseInt(trimmed, 10);
};

/** Number of options that differ from the defaults (for the section summary). */
export const countScrapeOptionsSet = (form: ScrapeOptionsForm, allowMobile = true): number =>
  [
    !form.onlyMainContent,
    form.waitFor.trim() !== '',
    form.waitForSelector.trim() !== '',
    form.timeout.trim() !== '',
    form.includeTags.length > 0,
    form.excludeTags.length > 0,
    form.headers.some((h) => h.key.trim() || h.value.trim()),
    form.cookies.some((c) => c.name.trim() || c.value.trim()),
    allowMobile && form.mobile,
    form.blockAds,
  ].filter(Boolean).length;

/**
 * Validates the form and converts it to the API shape. Returns `options`
 * (undefined when nothing was set) or the first validation error.
 */
export const buildScrapeOptions = (
  form: ScrapeOptionsForm,
  { allowMobile = true }: { allowMobile?: boolean } = {}
): { options?: ScrapeOptions; error?: string } => {
  const L = SCRAPE_OPTION_LIMITS;
  const options: ScrapeOptions = {};

  if (!form.onlyMainContent) options.onlyMainContent = false;

  if (form.waitFor.trim() !== '') {
    const value = parseIntStrict(form.waitFor);
    if (value === null || value < L.waitForMin || value > L.waitForMax) {
      return { error: `"Wait for" must be a whole number between ${L.waitForMin} and ${L.waitForMax} ms.` };
    }
    options.waitFor = value;
  }

  const waitForSelector = form.waitForSelector.trim();
  if (waitForSelector) {
    if (waitForSelector.length > L.selectorMaxLength) {
      return { error: `"Wait for selector" must be at most ${L.selectorMaxLength} characters.` };
    }
    options.waitForSelector = waitForSelector;
  }

  if (form.timeout.trim() !== '') {
    const value = parseIntStrict(form.timeout);
    if (value === null || value < L.timeoutMin || value > L.timeoutMax) {
      return { error: `Timeout must be a whole number between ${L.timeoutMin} and ${L.timeoutMax} ms.` };
    }
    options.timeout = value;
  }

  for (const [field, label] of [['includeTags', 'Include selectors'], ['excludeTags', 'Exclude selectors']] as const) {
    const tags = form[field].map((t) => t.trim()).filter(Boolean);
    if (tags.length > L.maxTags) return { error: `${label}: at most ${L.maxTags} selectors.` };
    if (tags.some((t) => t.length > L.selectorMaxLength)) {
      return { error: `${label}: each selector must be at most ${L.selectorMaxLength} characters.` };
    }
    if (tags.length > 0) options[field] = tags;
  }

  const headerRows = form.headers.filter((h) => h.key.trim() || h.value.trim());
  if (headerRows.length > L.maxHeaders) return { error: `At most ${L.maxHeaders} headers.` };
  if (headerRows.length > 0) {
    const headers: Record<string, string> = {};
    for (const row of headerRows) {
      const key = row.key.trim();
      if (!key) return { error: 'Every header needs a name.' };
      if (!HEADER_NAME_PATTERN.test(key)) return { error: `"${key}" is not a valid header name.` };
      if (RESERVED_HEADER_NAMES.includes(key)) return { error: `"${key}" can't be used as a header name.` };
      if (DISALLOWED_HEADERS.includes(key.toLowerCase())) {
        return { error: key.toLowerCase() === 'cookie' ? 'Use the Cookies list instead of a Cookie header.' : `The "${key}" header can't be set.` };
      }
      if (Object.keys(headers).some((k) => k.toLowerCase() === key.toLowerCase())) {
        return { error: `Header "${key}" is listed twice.` };
      }
      if (row.value.length > L.headerValueMaxLength || /[\r\n]/.test(row.value)) {
        return { error: `Header "${key}" value must be a single line of at most ${L.headerValueMaxLength} characters.` };
      }
      headers[key] = row.value;
    }
    options.headers = headers;
  }

  const cookieRows = form.cookies.filter((c) => c.name.trim() || c.value.trim() || c.domain.trim());
  if (cookieRows.length > L.maxCookies) return { error: `At most ${L.maxCookies} cookies.` };
  if (cookieRows.length > 0) {
    const cookies: NonNullable<ScrapeOptions['cookies']> = [];
    for (const row of cookieRows) {
      const name = row.name.trim();
      const domain = row.domain.trim();
      if (!name) return { error: 'Every cookie needs a name.' };
      if (row.value.length > L.headerValueMaxLength) {
        return { error: `Cookie "${name}" value must be at most ${L.headerValueMaxLength} characters.` };
      }
      if (domain.length > 500 || (row.path?.length ?? 0) > 500) {
        return { error: `Cookie "${name}" domain and path must be at most 500 characters.` };
      }
      cookies.push({ name, value: row.value, ...(domain ? { domain } : {}), ...(row.path ? { path: row.path } : {}) });
    }
    options.cookies = cookies;
  }

  if (allowMobile && form.mobile) options.mobile = true;
  if (form.blockAds) options.blockAds = true;

  return { options: Object.keys(options).length > 0 ? options : undefined };
};
