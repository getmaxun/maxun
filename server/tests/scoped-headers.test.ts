import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as serverCopy from '../src/utils/scopedHeaders';
import * as engineCopy from '../../maxun-core/src/utils/scopedHeaders';

type Reply = { status: number; location?: string };

/** Minimal stand-in for a Playwright Route. */
const fakeRoute = (url: string, replies: Record<string, Reply>, opts: { method?: string; resourceType?: string } = {}) => {
  const calls: any[] = [];
  const route = {
    calls,
    request: () => ({
      url: () => url,
      headers: () => ({ accept: '*/*' }),
      method: () => opts.method || 'GET',
      resourceType: () => opts.resourceType || 'document',
    }),
    fetch: async (o: any) => {
      const target = o.url || url;
      calls.push(['fetch', target, o.headers['x-secret'] ?? null]);
      const reply = replies[target] || { status: 200 };
      return { status: () => reply.status, headers: () => (reply.location ? { location: reply.location } : {}) };
    },
    fallback: async (o?: any) => { calls.push(['fallback', o?.headers?.['x-secret'] ?? null]); },
    fulfill: async (o: any) => { calls.push(['fulfill', o.response.status()]); },
    abort: async (reason: string) => { calls.push(['abort', reason]); },
  };
  return route;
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
    const route = fakeRoute('https://tracker.test/pixel', {}, { resourceType: 'image' });
    await mod.routeWithScopedHeaders(route, options);
    assert.deepEqual(route.calls, [['fallback', null]]);
  });

  test(`${label}: in-scope requests are fetched with the headers`, async () => {
    const route = fakeRoute('http://example.com/page', {});
    await mod.routeWithScopedHeaders(route, options);
    assert.deepEqual(route.calls, [['fetch', 'http://example.com/page', 's'], ['fulfill', 200]]);
  });

  test(`${label}: a redirect leaving the scope is followed without the headers`, async () => {
    const route = fakeRoute('http://example.com/go', { 'http://example.com/go': { status: 302, location: 'https://other.test/landing' } });
    await mod.routeWithScopedHeaders(route, options);
    assert.deepEqual(route.calls, [['fetch', 'http://example.com/go', 's'], ['fulfill', 302]]);
  });

  test(`${label}: a redirect chain leaving the scope on a later hop is not handed the headers`, async () => {
    const route = fakeRoute('http://example.com/a', {
      'http://example.com/a': { status: 301, location: '/b' },
      'http://example.com/b': { status: 302, location: 'https://other.test/' },
    });
    await mod.routeWithScopedHeaders(route, options);
    assert.deepEqual(route.calls.at(-1), ['fulfill', 301]);
  });

  test(`${label}: a redirect chain that stays in scope keeps the headers`, async () => {
    const route = fakeRoute('http://example.com/', { 'http://example.com/': { status: 301, location: 'https://www.example.com/' } });
    await mod.routeWithScopedHeaders(route, options);
    assert.deepEqual(route.calls, [
      ['fetch', 'http://example.com/', 's'],
      ['fetch', 'https://www.example.com/', 's'],
      ['fallback', 's'],
    ]);
  });

  test(`${label}: blocked destinations are aborted before any fetch`, async () => {
    const route = fakeRoute('http://example.com/', {});
    await mod.routeWithScopedHeaders(route, { ...options, isBlocked: async () => 'private address' });
    assert.deepEqual(route.calls, [['abort', 'blockedbyclient']]);
  });

  test(`${label}: streaming requests pass through without the headers`, async () => {
    const route = fakeRoute('http://example.com/events', {}, { resourceType: 'eventsource' });
    await mod.routeWithScopedHeaders(route, options);
    assert.deepEqual(route.calls, [['fallback', null]]);
  });
}
