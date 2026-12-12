import { Page } from "playwright-core";
import { parseMarkdown } from "./markdown";
import logger from "../logger";
import { isBackgroundRequest } from "../utils/backgroundRequests";
import { assertSafeNavigationUrl, checkRequestUrl } from '../utils/navigation-guard';
import { headerScopeFor, isInHeaderScope, routeWithScopedHeaders } from '../utils/scopedHeaders';
import {
  ScrapeOptions, applyTagFilters, isAdHost, scrapeOptionsNeedNavigation,
  MOBILE_VIEWPORT, MOBILE_USER_AGENT,
} from '../utils/scrapeOptions';

interface PageState {
  /** Open XHR/fetch requests that can carry page data. */
  pending: number;
  /** URL the page was last made ready for (wait + overlay dismissal). */
  readyFor?: string;
  /**
   * URL the page last waited on (settle wait only, without overlay
   * dismissal): a screenshot sets this, so a later text / markdown capture
   * skips the wait but still dismisses overlays.
   */
  settledFor?: string;
  /** Cleaned DOM snapshot shared by the markdown and HTML formats. */
  snapshot?: { url: string; html: Promise<string> };
  /** Scrape options already applied to this page (request-level settings). */
  appliedOptions?: ScrapeOptions;
  /**
   * Documents served from an in-scope redirect chain with custom headers keep
   * the requested URL in the browser; requested URL -> where the chain ended.
   */
  redirectedTo?: Map<string, string>;
}

const pageStates = new WeakMap<Page, PageState>();

/** Analytics, ads and chat widgets never carry page content and may never finish. */
const isDataRequest = (req: any) => {
  const type = req.resourceType();
  return (type === 'xhr' || type === 'fetch') && !isBackgroundRequest(req.url());
};

function ensurePageState(page: Page): PageState {
  const existing = pageStates.get(page);
  if (existing) return existing;
  const state: PageState = { pending: 0 };
  const tracked = new WeakSet<object>();
  pageStates.set(page, state);
  page.on('request', (req) => {
    if (!isDataRequest(req)) return;
    tracked.add(req);
    state.pending++;
  });
  const done = (req: any) => {
    if (!tracked.has(req)) return;
    tracked.delete(req);    
    state.pending = Math.max(0, state.pending - 1);
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  // Any main-frame navigation invalidates readiness and the cached snapshot.
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    state.readyFor = undefined;
    state.settledFor = undefined;
    state.snapshot = undefined;
  });
  return state;
}

const idle = (page: Page, timeout: number) =>
  page.evaluate((t) => new Promise<void>((resolve) => {
    if ('requestIdleCallback' in window) {
      (window as any).requestIdleCallback(() => resolve(), { timeout: t });
    } else {
      setTimeout(resolve, Math.min(t, 300));
    }
  }), timeout).catch(() => {});


async function waitForPageReady(page: Page): Promise<void> {
  try {
    const state = ensurePageState(page);
    await idle(page, 3000);

    const deadline = Date.now() + 8000;
    while (state.pending > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    await idle(page, 2000);
  } catch {}
}

/** waitForPageReady plus the scrape options' waitForSelector / waitFor. */
async function waitForPageReadyWithOptions(page: Page, options: ScrapeOptions): Promise<void> {
  await waitForPageReady(page);
  if (options.waitForSelector) {
    await page.waitForSelector(options.waitForSelector, { state: 'attached', timeout: options.timeout ?? 30000 })
      .catch((err: any) => logger.log('warn', `[Scrape] waitForSelector "${options.waitForSelector}" did not match: ${err?.message || err}`));
  }
  if (options.waitFor && options.waitFor > 0 && !page.isClosed()) {
    await page.waitForTimeout(options.waitFor).catch(() => {});
  }
}

/**
 * Applies request-level scrape options (headers, cookies, mobile emulation,
 * ad blocking) to a page once, before it navigates. Every step is
 * best-effort: a failure is logged and the scrape carries on without it.
 */
async function applyRequestOptions(page: Page, options: ScrapeOptions, targetUrl: string): Promise<void> {
  const state = ensurePageState(page);
  if (state.appliedOptions) return;
  state.appliedOptions = options;
  const customHeaders = options.headers && Object.keys(options.headers).length > 0 ? options.headers : undefined;

  if (options.mobile) {
    await page.setViewportSize(MOBILE_VIEWPORT)
      .catch((err: any) => logger.log('warn', `[Scrape] Mobile viewport failed: ${err?.message}`));
    // The mobile User-Agent goes to every request (it is not a credential);
    // a User-Agent in the custom headers still wins on the target origin.
    await page.setExtraHTTPHeaders({ 'User-Agent': MOBILE_USER_AGENT })
      .catch((err: any) => logger.log('warn', `[Scrape] Mobile user agent header could not be set: ${err?.message}`));
    // navigator.userAgent and touch support too, where the browser is Chromium.
    try {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: MOBILE_USER_AGENT });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }).catch(() => {});
    } catch {
      // Not Chromium: the User-Agent request header still applies.
    }
  }

  if (options.cookies && options.cookies.length > 0) {
    let host = '';
    try { host = new URL(targetUrl).hostname; } catch {}
    for (const cookie of options.cookies) {
      const domain = (cookie.domain || host).toLowerCase();
      if (!domain) continue;
      await page.context().addCookies([{ name: cookie.name, value: cookie.value, domain, path: cookie.path || '/' }])
        .catch((err: any) => logger.log('warn', `[Scrape] Cookie "${cookie.name}" could not be set: ${err?.message}`));
    }
  }

  if (options.blockAds || customHeaders) {
    // Custom headers often carry credentials: they go only to the target
    // page's origin, not to third-party resources or redirects leaving it.
    const headerScope = headerScopeFor(targetUrl);
    await page.route('**/*', (route) => {
      if (options.blockAds) {
        let host = '';
        try { host = new URL(route.request().url()).hostname; } catch {}
        if (host && isAdHost(host)) return route.abort('blockedbyclient').catch(() => {});
      }
      if (!customHeaders) return route.fallback().catch(() => {});
      return routeWithScopedHeaders(route, {
        headers: customHeaders,
        inScope: (url) => isInHeaderScope(url, headerScope),
        timeout: options.timeout ?? 30000,
        isBlocked: checkRequestUrl,
        onDocumentUrl: (from, to) => {
          // Reset at the start of every navigation attempt (a retry that is
          // not redirected must not keep an earlier attempt's mapping).
          if (from === to) state.redirectedTo?.delete(from);
          else (state.redirectedTo ??= new Map()).set(from, to);
        },
      });
    }).catch((err: any) => logger.log('warn', `[Scrape] Custom headers / ad blocking could not be enabled: ${err?.message}`));
  }
}

async function dismissOverlays(page: Page): Promise<void> {
  try {
    await page.keyboard.press('Escape').catch(() => {});
    await new Promise(r => setTimeout(r, 150));

    const clicked = await page.evaluate(() => {
      function isVisible(el: Element): boolean {
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
      }

      // Only buttons inside a pop-up layer may be clicked. A bare "×" or
      // "Close" button elsewhere is page content (a removable filter chip, a
      // calculator row, a tab) and clicking it changes what gets scraped.
      function inOverlay(el: Element): boolean {
        const vw = window.innerWidth, vh = window.innerHeight;
        for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
          const role = n.getAttribute('role');
          if (role === 'dialog' || role === 'alertdialog' || n.getAttribute('aria-modal') === 'true') return true;
          if (n.tagName === 'DIALOG' && (n as HTMLDialogElement).open) return true;
          if (window.getComputedStyle(n).position === 'fixed') {
            // A fixed layer counts when it covers the page: it blocks the
            // viewport centre or a large share of it. Thin fixed bars and
            // sidebars are layout, not something to close.
            const r = n.getBoundingClientRect();
            const blocksCentre = r.left <= vw / 2 && r.right >= vw / 2 && r.top <= vh / 2 && r.bottom >= vh / 2;
            const area = (Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0))) / (vw * vh || 1);
            const hinted = /modal|popup|pop-up|dialog|overlay|lightbox|newsletter|cookie|consent/i.test(String((n as HTMLElement).className || '') + ' ' + (n.id || ''));
            if (blocksCentre || area > 0.3 || hinted) return true;
            // A non-qualifying fixed element (e.g. a corner close button or a thin
            // toolbar) may still sit inside a dialog, so keep walking up.
          }
        }
        return false;
      }

      const SELECTORS = [
        '[role="dialog"] [aria-label*="close" i]',
        '[role="dialog"] [aria-label*="关闭"]',
        '[role="alertdialog"] [aria-label*="close" i]',
        '[role="alertdialog"] button',
        '[class*="modal" i] [class*="close" i]',
        '[class*="popup" i] [class*="close" i]',
        '[class*="dialog" i] [class*="close" i]',
        '[class*="overlay" i] [class*="close" i]',
        '[class*="modal" i] [class*="dismiss" i]',
        'button[aria-label*="close" i]',
        'button[aria-label*="关闭"]',
        'button[class*="close" i]',
        '.close-button', '.btn-close', '.modal__close',
      ];

      for (const sel of SELECTORS) {
        for (const el of Array.from(document.querySelectorAll(sel))) {
          if (isVisible(el) && inOverlay(el)) {
            (el as HTMLElement).click();
            return true;
          }
        }
      }

      const CLOSE_LABELS = new Set(['×', '✕', '✖', 'x', 'X', 'Close', 'close', '关闭', 'Dismiss', 'dismiss', 'Got it', '知道了', '我知道了']);
      for (const el of Array.from(document.querySelectorAll('button, [role="button"]'))) {
        const text = ((el as HTMLElement).innerText || '').trim();
        const label = (el.getAttribute('aria-label') || '').trim();
        if ((CLOSE_LABELS.has(text) || CLOSE_LABELS.has(label)) && isVisible(el) && inOverlay(el)) {
          (el as HTMLElement).click();
          return true;
        }
      }

      return false;
    }).catch(() => false);

    if (clicked) {
      // Give close animations a moment, then settle on the next idle frame.
      await new Promise(r => setTimeout(r, 300));
      await page.evaluate(() => new Promise<void>((resolve) => {
        if ('requestIdleCallback' in window) (window as any).requestIdleCallback(() => resolve(), { timeout: 400 });
        else setTimeout(resolve, 100);
      })).catch(() => {});
    }
  } catch {}
}

/**
 * Wait for the page to settle and dismiss overlays once per URL. Every format
 * (text, links, markdown, html) goes through here, so a run asking for several
 * formats pays the wait once instead of once per format.
 */
async function preparePage(page: Page, url: string, options: ScrapeOptions = {}): Promise<void> {
  await gotoWithFallback(page, url, false, options);
  const state = ensurePageState(page);
  const key = normaliseUrl(page.url() || url);
  if (state.readyFor === key) return;
  if (state.settledFor !== key) await waitForPageReadyWithOptions(page, options);
  await dismissOverlays(page);
  state.readyFor = normaliseUrl(page.url() || url);
  state.settledFor = state.readyFor;
}

const lastRequestedTarget = new WeakMap<object, string>();

const normaliseUrl = (u: string) => u.split('#')[0].replace(/\/$/, '');

async function gotoWithFallback(page: any, url: string, forScreenshot = false, options: ScrapeOptions = {}) {
  // Every scrape conversion navigates through here; refuse internal targets
  // before the browser is pointed at them.
  await assertSafeNavigationUrl(url);
  // Request-level options must be in place before the page loads, so a page
  // that is already on the URL is reloaded the first time they are applied.
  const mustNavigate = scrapeOptionsNeedNavigation(options) && !ensurePageState(page).appliedOptions;
  await applyRequestOptions(page, options, url);
  const timeout = options.timeout ?? 30000;
  try {
    const current = page.url();
    if (!mustNavigate && current && current !== 'about:blank') {
      const normalise = (u: string) => u.split('#')[0].split('?')[0].replace(/\/$/, '');
      if (normalise(current) === normalise(url)) return;
    }
  } catch {}
  lastRequestedTarget.set(page, normaliseUrl(url));

  const waitUntil = forScreenshot ? 'load' : 'domcontentloaded';
  let response;
  try {
    response = await page.goto(url, { waitUntil, timeout });
  } catch (err) {
    response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  }
  if (response && response.status() >= 500) {
    logger.log('warn', `[Scrape] ${url} returned HTTP ${response.status()}, retrying navigation once`);
    await new Promise(r => setTimeout(r, 2500));
    try {
      const retryResponse = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      return retryResponse;
    } catch {
      return response;
    }
  }
  return response;
}

/**
 * Serialise a cleaned copy of the document: shadow roots flattened to their
 * visible text, scripts/styles/embeds dropped, inline handlers stripped.
 *
 * Works on a clone so the live page keeps its styles and scripts. Earlier this
 * cleanup ran on the live DOM, which left later screenshots unstyled and broke
 * the page for the prompt agent that runs after scraping.
 */
function snapshotCleanHtml(page: Page): Promise<string> {
  return page.evaluate(() => {
    const live = document.documentElement;
    const clone = live.cloneNode(true) as Element;

    // Clone and live tree have identical structure, so walk them in lockstep
    // to pair each shadow host with its copy. Text is read from the live
    // (rendered) host, the replacement is made in the clone.
    const liveWalker = document.createTreeWalker(live, NodeFilter.SHOW_ELEMENT);
    const cloneWalker = document.createTreeWalker(clone, NodeFilter.SHOW_ELEMENT);
    const hosts: Array<[Element, Element]> = [];
    let l: Node | null = liveWalker.currentNode;
    let c: Node | null = cloneWalker.currentNode;
    while (l && c) {
      if ((l as Element).shadowRoot) hosts.push([l as Element, c as Element]);
      l = liveWalker.nextNode();
      c = cloneWalker.nextNode();
    }

    for (const [host, copy] of hosts) {
      let visibleText = '';
      const sr = host.shadowRoot!;
      if (sr.querySelector('[part*="digit"]')) {
        const extractDigits = (container: Element | null): string => {
          if (!container) return '';
          let result = '';
          container.querySelectorAll('[part*="digit"]').forEach(d => {
            const m = (d.getAttribute('style') || '').match(/--current:\s*(\d+)/);
            if (m) result += m[1];
          });
          return result;
        };
        const intPart = extractDigits(sr.querySelector('[part="integer"]'));
        const fracPart = extractDigits(sr.querySelector('[part="fraction"]'));
        if (intPart || fracPart) {
          visibleText = fracPart ? `${intPart || '0'}.${fracPart}` : (intPart || '0');
        }
      }
      if (!visibleText) visibleText = host.getAttribute('aria-label')?.trim() || '';
      if (!visibleText) visibleText = (host as HTMLElement).innerText?.trim() || '';
      if (!visibleText) visibleText = sr.textContent?.trim() || '';

      if (visibleText) {
        const span = document.createElement('span');
        span.textContent = visibleText;
        copy.parentNode?.insertBefore(span, copy);
      }
      copy.remove();
    }

    clone.querySelectorAll(
      "script, style, link[rel='stylesheet'], noscript, meta, iframe, object, embed, input[type='hidden']"
    ).forEach(e => e.remove());

    clone.querySelectorAll('*').forEach(el => {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || name === 'data-mx-id' || name === 'jsaction' || name === 'jsname') {
          el.removeAttribute(attr.name);
        }
      }
    });

    return clone.outerHTML;
  });
}

/**
 * One cleaned snapshot per page+URL, shared by the markdown and HTML formats,
 * with the scrape options' includeTags / excludeTags applied.
 */
async function getCleanHtml(page: Page, url: string, options: ScrapeOptions = {}): Promise<string> {
  await preparePage(page, url, options);
  const state = ensurePageState(page);
  const key = normaliseUrl(page.url() || url);
  if (!state.snapshot || state.snapshot.url !== key) {
    const html = snapshotCleanHtml(page).then((cleaned) =>
      applyTagFilters(cleaned, options.includeTags, options.excludeTags, (message) => logger.log('warn', `[Scrape] ${message}`)));
    state.snapshot = { url: key, html };
    html.catch(() => {
      if (state.snapshot?.html === html) state.snapshot = undefined;
    });
  }
  return state.snapshot.html;
}

/**
 * Fetches a webpage, strips scripts/styles/images/etc,
 * returns clean Markdown using parser.
 * @param url - The URL to convert
 * @param page - Existing Playwright page instance to use
 */
export async function convertPageToMarkdown(url: string, page: Page, options: ScrapeOptions = {}): Promise<string> {
  try {
    logger.log('info', `[Scrape] Using existing page instance for markdown conversion of ${url}`);
    const cleanedHtml = await getCleanHtml(page, url, options);
    const pageUrl = page.url() || url;
    const baseUrl = ensurePageState(page).redirectedTo?.get(pageUrl) ?? pageUrl;
    return await parseMarkdown(cleanedHtml, baseUrl, { onlyMainContent: options.onlyMainContent });
  } catch (error: any) {
    logger.error(`[Scrape] Error during markdown conversion: ${error.message}`);
    throw error;
  }
}

/**
 * Fetches a webpage, strips scripts/styles/etc, returns clean HTML.
 * @param url - The URL to convert
 * @param page - Existing Playwright page instance to use
 */
export async function convertPageToHTML(url: string, page: Page, options: ScrapeOptions = {}): Promise<string> {
  try {
    logger.log('info', `[Scrape] Using existing page instance for HTML conversion of ${url}`);
    return await getCleanHtml(page, url, options);
  } catch (error: any) {
    logger.error(`[Scrape] Error during HTML conversion: ${error.message}`);
    throw error;
  }
}

export async function convertPageToText(url: string, page: Page, options: ScrapeOptions = {}): Promise<string> {
  try {
    logger.log('info', `[Scrape] Using existing page instance for text conversion of ${url}`);
    await preparePage(page, url, options);

    const text = await page.evaluate(() => {
      const body = document.body;
      if (!body) return '';
      return body.innerText || body.textContent || '';
    });

    return text ? text.trim() : '';
  } catch (error: any) {
    logger.error(`[Scrape] Error during text conversion: ${error.message}`);
    throw error;
  }
}

/**
 * Returns the target page's full rendered HTML with no cleaning (the rawHtml format).
 * Navigates and waits for readiness like the other formats, so it works when
 * rawHtml is the only format requested.
 * @param url - The URL to read
 * @param page - Existing Playwright page instance to use
 */
export async function convertPageToRawHtml(url: string, page: Page, options: ScrapeOptions = {}): Promise<string> {
  try {
    logger.log('info', `[Scrape] Capturing raw HTML of ${url}`);
    // Navigation options (headers, cookies, waits) apply; the HTML itself is not filtered.
    await preparePage(page, url, options);
    return await page.content();
  } catch (error: any) {
    logger.error(`[Scrape] Error during raw HTML capture: ${error.message}`);
    throw error;
  }
}

/**
 * Returns the page's absolute http(s) links, de-duplicated in document order.
 * @param url - The URL to read
 * @param page - Existing Playwright page instance to use
 */
export async function convertPageToLinks(url: string, page: Page, options: ScrapeOptions = {}): Promise<string[]> {
  try {
    logger.log('info', `[Scrape] Extracting links from ${url}`);
    await preparePage(page, url, options);

    return await page.evaluate(() => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const a of Array.from(document.querySelectorAll('a[href]'))) {
        const href = (a as HTMLAnchorElement).href;
        if (!href.startsWith('http') || seen.has(href)) continue;
        seen.add(href);
        out.push(href);
      }
      return out;
    });
  } catch (error: any) {
    logger.error(`[Scrape] Error during links extraction: ${error.message}`);
    throw error;
  }
}

/**
 * Takes a screenshot of the page
 * @param url - The URL to screenshot
 * @param page - Existing Playwright page instance to use
 * @param fullPage - Whether to capture the full scrollable page (true) or just visible viewport (false)
 */
export async function convertPageToScreenshot(url: string, page: Page, fullPage: boolean = false, options: ScrapeOptions = {}): Promise<Buffer> {
  try {
    const screenshotType = fullPage ? 'full page' : 'visible viewport';
    logger.log('info', `[Scrape] Taking ${screenshotType} screenshot of ${url}`);

    await gotoWithFallback(page, url, true, options);
    // Skip the settle wait if another format already waited on this URL.
    // Overlays are left alone (the screenshot shows the page as loaded), so
    // only settledFor is set: a later textual format still dismisses them.
    const state = ensurePageState(page);
    const key = normaliseUrl(page.url() || url);
    if (state.readyFor !== key && state.settledFor !== key) {
      await waitForPageReadyWithOptions(page, options);
      state.settledFor = normaliseUrl(page.url() || url);
    }
    await page.waitForFunction(
      () => Array.from(document.images).every(img => img.complete),
      { timeout: 5000 }
    ).catch(() => {});

    const screenshot = await page.screenshot({
      type: 'png',
      fullPage
    });

    return screenshot;
  } catch (error: any) {
    logger.error(`[Scrape] Error during screenshot: ${error.message}`);
    throw error;
  }
}
