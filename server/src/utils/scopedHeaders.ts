/**
 * Custom request headers from scrape options often carry credentials
 * (Authorization, API keys). They are sent only to the origin of the page
 * being scraped (and its www / non-www twin), never to third-party resources
 * that page loads, and never along a redirect that leaves that scope.
 *
 * Playwright applies header overrides to every hop of a redirect and does not
 * route the hops themselves, so a request that gets the headers is fetched
 * here without following redirects. When the redirect chain stays in scope the
 * browser is handed the request with the headers (all hops are trusted);
 * otherwise it gets the redirect response and follows it without them.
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

  let response: any;
  try {
    response = await route.fetch({ headers, maxRedirects: 0, timeout });
  } catch {
    // Not retried without the headers: an unauthenticated copy of the page
    // would silently replace the one asked for.
    await route.abort('failed').catch(() => {});
    return;
  }

  const method = String(request.method() || 'GET').toUpperCase();
  const location = response.headers()['location'];
  if (isRedirectStatus(response.status()) && location && (method === 'GET' || method === 'HEAD')) {
    let current = request.url();
    let next: string = location;
    let staysInScope = false;
    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
      let target: string;
      try {
        target = new URL(next, current).href;
      } catch {
        break;
      }
      if (!options.inScope(target) || await blocked(target)) break;
      let hopResponse: any;
      try {
        hopResponse = await route.fetch({ url: target, method, headers, maxRedirects: 0, timeout });
      } catch {
        break;
      }
      const hopLocation = hopResponse.headers()['location'];
      if (isRedirectStatus(hopResponse.status()) && hopLocation) {
        current = target;
        next = hopLocation;
        continue;
      }
      staysInScope = true;
      break;
    }
    if (staysInScope) {
      // Every hop is trusted: let the browser follow the chain with the headers.
      await route.fallback({ headers }).catch(() => {});
      return;
    }
  }

  // Final response, or a redirect out of scope: the browser follows it
  // without the custom headers.
  await route.fulfill({ response }).catch(() => {});
}
