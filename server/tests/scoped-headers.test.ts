import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { test } from 'node:test';
import * as serverCopy from '../src/utils/scopedHeaders';
import * as engineCopy from '../../maxun-core/src/utils/scopedHeaders';

/**
 * Stand-in for a Playwright Route whose fetch() performs a real HTTP request
 * (redirects not followed, like route.fetch with maxRedirects: 0).
 */
const httpRoute = (url: string, opts: { method?: string; resourceType?: string } = {}) => {
  const calls: any[] = [];
  let disposed = 0;
  let fetched = 0;
  const route = {
    calls,
    get undisposed() { return fetched - disposed; },
    request: () => ({
      url: () => url,
      headers: () => ({ accept: '*/*' }),
      method: () => opts.method || 'GET',
      resourceType: () => opts.resourceType || 'document',
    }),
    fetch: async (o: any) => {
      const res = await fetch(o.url || url, { method: o.method || opts.method || 'GET', headers: o.headers, redirect: 'manual' });
      const body = Buffer.from(await res.arrayBuffer());
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      fetched++;
      return { status: () => res.status, headers: () => headers, body: async () => body, dispose: async () => { disposed++; } };
    },
    fallback: async (o?: any) => { calls.push(['fallback', o?.headers?.['x-secret'] ?? null]); },
    fulfill: async (o: any) => { calls.push(['fulfill', o.status, o.headers.location ?? null, o.body.toString('latin1')]); },
    abort: async (reason: string) => { calls.push(['abort', reason]); },
  };
  return route;
};

/** Two local origins: "in" (in scope) and "out". Records what each received. */
const startServers = async () => {
  const seen: Array<[string, string, string | null]> = [];
  let ticketUsed = false;
  const outServer = createServer((q, s) => { seen.push(['out', q.url!, (q.headers['x-secret'] as string) ?? null]); s.end('outside'); });
  await new Promise<void>((r) => outServer.listen(0, '127.0.0.1', r));
  const out = `http://127.0.0.1:${(outServer.address() as AddressInfo).port}`;
  const inServer = createServer((q, s) => {
    const secret = (q.headers['x-secret'] as string) ?? null;
    seen.push(['in', q.url!, secret]);
    const redirect = (to: string) => { s.writeHead(302, { location: to }); s.end(); };
    if (q.url === '/ticket') {
      if (ticketUsed) { s.writeHead(403); return s.end('replayed'); }
      ticketUsed = true;
      return redirect('/content');
    }
    if (q.url === '/away') return redirect(`${out}/landing`);
    if (q.url === '/a') return redirect('/b');
    if (q.url === '/b') return secret ? redirect(`${out}/landing`) : (s.writeHead(401), s.end('no auth'));
    if (q.url === '/docs') return redirect('/docs/');
    s.writeHead(200, { 'content-type': 'text/html' });
    s.end(`<html><head></head><body>${q.url} ${secret ? 'authed' : 'anon'}</body></html>`);
  });
  await new Promise<void>((r) => inServer.listen(0, '127.0.0.1', r));
  const inside = `http://127.0.0.1:${(inServer.address() as AddressInfo).port}`;
  return { seen, inside, out, close: () => { inServer.close(); outServer.close(); } };
};

for (const [label, mod] of [['server', serverCopy], ['engine', engineCopy]] as const) {
  const scope = mod.headerScopeFor('http://example.com/start');
  const options = { headers: { 'x-secret': 's' }, inScope: (u: string) => mod.isInHeaderScope(u, scope) };

  test(`${label}: scope is the page's origin, its www twin and their https upgrade`, () => {
    assert.deepEqual(scope.sort(), ['http://example.com', 'http://www.example.com', 'https://example.com', 'https://www.example.com']);
    assert.deepEqual(mod.headerScopeFor('https://example.com:8443/'), ['https://example.com:8443', 'https://www.example.com:8443']);
    assert.deepEqual(mod.headerScopeFor('https://127.0.0.1/'), ['https://127.0.0.1']);
    assert.deepEqual(mod.headerScopeFor('about:blank'), []);
    assert.equal(mod.isInHeaderScope('https://cdn.example.net/x.js', scope), false);
    assert.equal(mod.isInHeaderScope('https://evil.example.com/', scope), false);
  });

  test(`${label}: third-party requests pass through without the headers`, async () => {
    const route = httpRoute('https://tracker.test/pixel', { resourceType: 'image' });
    await mod.routeWithScopedHeaders(route, options);
    assert.deepEqual(route.calls, [['fallback', null]]);
  });

  test(`${label}: streaming requests pass through without the headers`, async () => {
    const route = httpRoute('http://example.com/events', { resourceType: 'eventsource' });
    await mod.routeWithScopedHeaders(route, options);
    assert.deepEqual(route.calls, [['fallback', null]]);
  });

  test(`${label}: blocked destinations are aborted before any request`, async () => {
    const route = httpRoute('http://example.com/');
    await mod.routeWithScopedHeaders(route, { ...options, isBlocked: async () => 'private address' });
    assert.deepEqual(route.calls, [['abort', 'blockedbyclient']]);
  });

  test(`${label}: redirects are followed once, with the headers only in scope`, async () => {
    const srv = await startServers();
    try {
      const local = mod.headerScopeFor(srv.inside);
      const opts = { headers: { 'x-secret': 's' }, inScope: (u: string) => mod.isInHeaderScope(u, local) };

      // One-shot 302: followed once, never replayed; fulfilled with the final page.
      let redirected: string[] = [];
      let route = httpRoute(`${srv.inside}/ticket`);
      await mod.routeWithScopedHeaders(route, { ...opts, onDocumentUrl: (from, to) => { redirected = [from, to]; } });
      assert.equal(route.calls.length, 1);
      assert.equal(route.calls[0][1], 200);
      assert.match(route.calls[0][3], /\/content authed/);
      assert.match(route.calls[0][3], new RegExp(`<base href="${srv.inside}/content">`));
      assert.deepEqual(redirected, [`${srv.inside}/ticket`, `${srv.inside}/content`]);
      assert.equal(route.undisposed, 0);

      // 302 out of scope: the browser gets the redirect, nothing reaches the other origin from here.
      route = httpRoute(`${srv.inside}/away`);
      await mod.routeWithScopedHeaders(route, opts);
      assert.deepEqual(route.calls.map((c) => c.slice(0, 3)), [['fulfill', 302, `${srv.out}/landing`]]);

      // Multi-hop: the in-scope intermediate hop keeps the headers; the hop leaving scope is handed over.
      route = httpRoute(`${srv.inside}/a`);
      await mod.routeWithScopedHeaders(route, opts);
      assert.deepEqual(route.calls.map((c) => c.slice(0, 3)), [['fulfill', 302, `${srv.out}/landing`]]);

      // In-scope chain ending on a page that needs the headers.
      route = httpRoute(`${srv.inside}/docs`);
      await mod.routeWithScopedHeaders(route, opts);
      assert.match(route.calls[0][3], /\/docs\/ authed/);
      assert.equal(route.undisposed, 0);

      assert.equal(srv.seen.filter(([, url]) => url === '/ticket').length, 1);
      assert.deepEqual(srv.seen.filter(([where]) => where === 'out'), []);
      assert.ok(srv.seen.filter(([where]) => where === 'in').every(([, , secret]) => secret === 's'));
    } finally {
      srv.close();
    }
  });
}

for (const [label, mod] of [['server', serverCopy], ['engine', engineCopy]] as const) {
  const url = 'https://example.com/final';
  const tag = `<base href="${url}">`;

  test(`${label}: <base> is added to UTF-8 documents`, () => {
    const out = mod.injectBase(Buffer.from('<html><head></head><body>é</body></html>', 'utf8'), url, 'text/html; charset=utf-8');
    assert.equal(out.toString('utf8'), `<html><head>${tag}</head><body>é</body></html>`);
  });

  test(`${label}: <base> is added after a UTF-8 BOM`, () => {
    const out = mod.injectBase(Buffer.from('﻿<html><body>é</body></html>', 'utf8'), url, 'text/html');
    assert.equal(out.toString('utf8'), `﻿${tag}<html><body>é</body></html>`);
  });

  test(`${label}: UTF-16 documents are left untouched`, () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<html><head></head></html>', 'utf16le')]);
    assert.equal(mod.injectBase(le, url, 'text/html'), le);
    const declared = Buffer.from('<html><head></head></html>', 'utf16le');
    assert.equal(mod.injectBase(declared, url, 'text/html; charset=UTF-16LE'), declared);
    assert.equal(mod.injectBase(declared, url, 'text/html'), declared);
  });

  test(`${label}: the Content-Type charset decides`, () => {
    const latin = Buffer.from('<html><head></head><body>\xe9</body></html>', 'latin1');
    assert.equal(mod.injectBase(latin, url, 'text/html; charset="ISO-8859-1"').toString('latin1'), `<html><head>${tag}</head><body>\xe9</body></html>`);
    const sjis = Buffer.from('<html><head></head></html>', 'latin1');
    assert.equal(mod.injectBase(sjis, url, 'text/html; charset=Shift_JIS'), sjis);
  });
}

test('a document request resets its URL mapping before it is fetched', async () => {
  const srv = await startServers();
  try {
    const local = serverCopy.headerScopeFor(srv.inside);
    const events: Array<[string, string]> = [];
    const route = httpRoute(`${srv.inside}/plain`);
    await serverCopy.routeWithScopedHeaders(route, {
      headers: { 'x-secret': 's' },
      inScope: (u: string) => serverCopy.isInHeaderScope(u, local),
      onDocumentUrl: (from, to) => { events.push([from, to]); },
    });
    assert.deepEqual(events, [[`${srv.inside}/plain`, `${srv.inside}/plain`]]);
  } finally {
    srv.close();
  }
});
