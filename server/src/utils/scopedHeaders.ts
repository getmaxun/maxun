/**
 * Custom request headers from scrape options often carry credentials
 * (Authorization, API keys). They are sent only to the origin of the page
 * being scraped (and its www / non-www twin), never to third-party resources
 * that page loads, and never along a redirect that leaves that scope.
 *
 * Playwright applies header overrides to every hop of a redirect and does not
 * route the hops themselves, so a request that gets the headers is fetched
 * here with redirects followed by hand, each hop exactly once (a one-shot
 * redirect is never replayed): in-scope hops carry the headers; the first hop
 * that leaves the scope is not fetched here at all, the browser is handed the
 * redirect to it and follows it without the headers. A chain that ends in
 * scope is fulfilled with its final response (an HTML document gets a <base>
 * for the final URL so relative links resolve as they would there). The
 * browser is never asked to send the headers itself.
 *
 * Kept in sync with maxun-core/src/utils/scopedHeaders.ts (the engine uses its
 * own copy for crawl and search pages).
 */

/** Resource types that stream or never redirect usefully: passed through without the headers. */
const UNFETCHED_RESOURCE_TYPES = new Set(['eventsource', 'media', 'websocket']);
const MAX_REDIRECT_HOPS = 10;

const isRedirectStatus = (status: number) => status >= 300 && status < 400 && status !== 304;

/**
 * Origins custom headers may be sent to for a page at `url`: its own origin,
 * the www / non-www variant of its host (same scheme and port), and for an
 * http URL on the default port the https upgrade of both. Never a downgrade to
 * http, never another host. Empty for non-http(s) URLs.
 */
export function headerScopeFor(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];
  const host = parsed.hostname.toLowerCase();
  const hosts = [host];
  const isIp = /^[\d.]+$/.test(host) || host.startsWith('[');
  if (!isIp && host.includes('.')) {
    const twin = host.startsWith('www.') ? host.slice(4) : `www.${host}`;
    if (twin.includes('.')) hosts.push(twin);
  }
  const protocols = parsed.protocol === 'http:' && !parsed.port ? ['http:', 'https:'] : [parsed.protocol];
  const origins: string[] = [];
  for (const protocol of protocols) {
    for (const h of hosts) {
      try {
        const variant = new URL(parsed.href);
        variant.protocol = protocol;
        variant.hostname = h;
        if (!origins.includes(variant.origin)) origins.push(variant.origin);
      } catch {}
    }
  }
  return origins;
}

/** Whether `url`'s origin is one of `scope` (as returned by headerScopeFor). */
export function isInHeaderScope(url: string, scope: readonly string[]): boolean {
  if (scope.length === 0) return false;
  try {
    return scope.includes(new URL(url).origin);
  } catch {
    return false;
  }
}

export interface ScopedHeaderRouteOptions {
  /** The custom headers (non-empty). */
  headers: Record<string, string>;
  /** Whether a URL may receive the headers. */
  inScope: (url: string) => boolean;
  /** Timeout for each fetch made here, in milliseconds. */
  timeout?: number;
  /**
   * Destination check for requests fetched here instead of by the browser
   * (they bypass any context-level route). Returns a reason to block, or
   * null/undefined to allow.
   */
  isBlocked?: (url: string) => Promise<string | null | undefined>;
  /**
   * Called for every in-scope document request: once when it starts with
   * `finalUrl` equal to the requested URL (so a mapping from an earlier
   * attempt never survives a retry), and again when it is fulfilled from an
   * in-scope redirect chain, with where the chain ended. The browser keeps
   * the requested URL in that case.
   */
  onDocumentUrl?: (requestedUrl: string, finalUrl: string) => void;
}

/**
 * Handles one routed request: out-of-scope requests fall through unchanged;
 * in-scope requests get the headers as described above.
 */
export async function routeWithScopedHeaders(route: any, options: ScopedHeaderRouteOptions): Promise<void> {
  const request = route.request();
  if (!options.inScope(request.url()) || UNFETCHED_RESOURCE_TYPES.has(request.resourceType())) {
    await route.fallback().catch(() => {});
    return;
  }

  const isDocument = request.resourceType() === 'document';
  if (isDocument) options.onDocumentUrl?.(request.url(), request.url());

  const headers = { ...request.headers(), ...options.headers };
  const timeout = options.timeout ?? 30000;
  const blocked = async (url: string) => {
    if (!options.isBlocked) return false;
    try {
      return !!(await options.isBlocked(url));
    } catch {
      return true;
    }
  };

  if (await blocked(request.url())) {
    await route.abort('blockedbyclient').catch(() => {});
    return;
  }

  const method = String(request.method() || 'GET').toUpperCase();
  const followable = method === 'GET' || method === 'HEAD';
  const fetched: any[] = [];
  try {
    let current = request.url();
    let response: any;
    try {
      response = await route.fetch({ headers, maxRedirects: 0, timeout });
    } catch {
      // Not retried without the headers: an unauthenticated copy of the page
      // would silently replace the one asked for.
      await route.abort('failed').catch(() => {});
      return;
    }
    fetched.push(response);

    for (let hop = 0; ; hop++) {
      const location = response.headers()['location'];
      if (!isRedirectStatus(response.status()) || !location || !followable) break;
      let target: string;
      try {
        target = new URL(location, current).href;
      } catch {
        break;
      }
      if (!options.inScope(target)) {
        // Leaves the scope: the browser follows this redirect itself, without
        // the custom headers. Location is made absolute, since the browser
        // resolves it against the URL it requested, not the hop's.
        await fulfillWith(route, response, { location: target });
        return;
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        await route.abort('failed').catch(() => {});
        return;
      }
      if (await blocked(target)) {
        await route.abort('blockedbyclient').catch(() => {});
        return;
      }
      try {
        response = await route.fetch({ url: target, method, headers, maxRedirects: 0, timeout });
      } catch {
        await route.abort('failed').catch(() => {});
        return;
      }
      fetched.push(response);
      current = target;
    }

    const redirectedDocument = current !== request.url() && isDocument;
    if (redirectedDocument) options.onDocumentUrl?.(request.url(), current);
    await fulfillWith(route, response, { baseUrl: redirectedDocument ? current : undefined });
  } finally {
    // route.fetch keeps each body until disposed.
    for (const response of fetched) {
      try { await response.dispose(); } catch {}
    }
  }
}

/**
 * Fulfills the routed request with a fetched response. The body is already
 * decoded, so encoding / length headers are dropped.
 */
async function fulfillWith(route: any, response: any, opts: { location?: string; baseUrl?: string }): Promise<void> {
  try {
    const headers: Record<string, string> = { ...response.headers() };
    delete headers['content-encoding'];
    delete headers['content-length'];
    delete headers['transfer-encoding'];
    if (opts.location) headers['location'] = opts.location;
    let body: Buffer = await response.body();
    if (opts.baseUrl && /text\/html/i.test(headers['content-type'] || '')) {
      body = injectBase(body, opts.baseUrl, headers['content-type']);
    }
    await route.fulfill({ status: response.status(), headers, body });
  } catch {
    await route.abort('failed').catch(() => {});
  }
}

/** Charsets in which every ASCII byte stands for that ASCII character. */
const ASCII_COMPATIBLE_CHARSET = /^(utf-?8|us-ascii|ascii|iso-8859-\d+|latin-?1|windows-125\d|cp125\d)$/i;

/**
 * Adds <base href> for `url` to an HTML document that has none. The tag is
 * ASCII, so it is spliced in at byte level only when the document's encoding
 * keeps ASCII bytes as ASCII (UTF-8 with or without BOM, Latin-1, Windows
 * code pages, or no declared charset). Any other encoding (UTF-16, Shift_JIS,
 * ...) is returned unchanged rather than risk corrupting it.
 */
export function injectBase(body: Buffer, url: string, contentType?: string): Buffer {
  if (body.length >= 2 && ((body[0] === 0xff && body[1] === 0xfe) || (body[0] === 0xfe && body[1] === 0xff))) return body;
  const declared = /charset\s*=\s*["']?([^"';\s]+)/i.exec(contentType || '')?.[1];
  if (declared && !ASCII_COMPATIBLE_CHARSET.test(declared)) return body;
  // No declared charset: NUL bytes near the start mean a UTF-16/32 document.
  if (!declared && body.subarray(0, 512).includes(0)) return body;
  // latin1 maps bytes 1:1, so the rest of the document is untouched.
  const html = body.toString('latin1');
  if (/<base[\s>]/i.test(html)) return body;
  const tag = `<base href="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`;
  const head = html.match(/<head[^>]*>/i);
  const bom = html.startsWith('\xef\xbb\xbf') ? 3 : 0;
  const at = head ? head.index! + head[0].length : bom;
  return Buffer.from(html.slice(0, at) + tag + html.slice(at), 'latin1');
}
