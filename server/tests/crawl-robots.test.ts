import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isAllowedByRobotsPolicy,
  isAllowedByRobotsRules,
  normalizeRobotsPath,
  parseRobotsContent,
  robotsPolicyCrawlDelay,
  robotsPolicyFromResponse,
} from '../../maxun-core/src/utils/robots';
import { HostThrottle, UrlReservations, insertByDepth } from '../../maxun-core/src/utils/crawl';
import { crawlConfigIdentity } from '../src/utils/crawl-options';

const rules = (text: string) => parseRobotsContent(`User-agent: *\n${text}`);

test('unreserved escapes are decoded, reserved ones kept encoded', () => {
  assert.equal(normalizeRobotsPath('/%70rivate'), '/private');
  assert.equal(normalizeRobotsPath('/a%7e%2D%5f%2e'), '/a~-_.');
  assert.equal(normalizeRobotsPath('/a%2fb'), '/a%2Fb');
  assert.equal(normalizeRobotsPath('/a%3Fb%25'), '/a%3Fb%25');
  assert.equal(normalizeRobotsPath('/café'), '/caf%C3%A9');
});

test('a rule matches a path spelled with unreserved escapes', () => {
  const r = rules('Disallow: /private');
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/private'), false);
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/%70rivate'), false);
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/%70rivate/page'), false);
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/public'), true);
});

test('an encoded slash is not a path separator', () => {
  const r = rules('Disallow: /a/b');
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/a/b'), false);
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/a%2Fb'), true);
  assert.equal(isAllowedByRobotsRules(rules('Disallow: /a%2Fb'), 'https://x.test/a%2fb'), false);
});

test('equivalent rules rank equally, so Allow wins the tie', () => {
  const r = rules('Allow: /café\nDisallow: /caf%C3%A9');
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/caf%C3%A9'), true);
  const r2 = rules('Allow: /%70age\nDisallow: /page');
  assert.equal(isAllowedByRobotsRules(r2, 'https://x.test/page'), true);
  // A longer (more specific) normalized rule still wins.
  assert.equal(isAllowedByRobotsRules(rules('Allow: /\nDisallow: /private'), 'https://x.test/private/x'), false);
  assert.equal(isAllowedByRobotsRules(rules('Disallow: /\nAllow: /public'), 'https://x.test/public/x'), true);
});

test('wildcards, anchors and query rules still match', () => {
  const r = rules('Disallow: /*.pdf$\nDisallow: /search?private=1');
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/docs/a.pdf'), false);
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/docs/a.pdf?x'), true);
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/search?private=1&q=a'), false);
  assert.equal(isAllowedByRobotsRules(r, 'https://x.test/search?q=a'), true);
});

test('robots.txt status maps to rules, unavailable or unreachable (RFC 9309 2.3.1)', () => {
  const ok = robotsPolicyFromResponse(200, 'User-agent: *\nDisallow: /x\nCrawl-delay: 2');
  assert.equal(ok.status, 'rules');
  assert.equal(isAllowedByRobotsPolicy(ok, 'https://x.test/x'), false);
  assert.equal(isAllowedByRobotsPolicy(ok, 'https://x.test/y'), true);
  assert.equal(robotsPolicyCrawlDelay(ok), 2000);

  // A fetched but empty file is "no rules", not an error.
  assert.equal(isAllowedByRobotsPolicy(robotsPolicyFromResponse(200, ''), 'https://x.test/x'), true);

  for (const status of [400, 401, 403, 404, 410, 429]) {
    const p = robotsPolicyFromResponse(status, '');
    assert.equal(p.status, 'unavailable', String(status));
    assert.equal(isAllowedByRobotsPolicy(p, 'https://x.test/anything'), true);
    assert.equal(robotsPolicyCrawlDelay(p), null);
  }
  for (const status of [500, 502, 503, 504, null, 0, 304]) {
    const p = robotsPolicyFromResponse(status, 'User-agent: *\nAllow: /');
    assert.equal(p.status, 'unreachable', String(status));
    assert.equal(isAllowedByRobotsPolicy(p, 'https://x.test/'), false);
  }
});

test('insertByDepth keeps the queue ordered by depth', () => {
  const q = [{ url: 'a', depth: 1 }, { url: 'b', depth: 1 }, { url: 'c', depth: 2 }];
  insertByDepth(q, { url: 'x', depth: 1 });
  insertByDepth(q, { url: 'y', depth: 3 });
  insertByDepth(q, { url: 'z', depth: 2 });
  assert.deepEqual(q.map((i) => i.url), ['a', 'b', 'x', 'c', 'z', 'y']);
});

test('a tentative key keeps query variants until one passes robots.txt', () => {
  const r = new UrlReservations();
  const draft = { url: 'https://e.test/report?draft=1', depth: 1 };
  const final = { url: 'https://e.test/report?draft=0', depth: 1 };
  assert.equal(r.admit('https://e.test/report', draft.url, draft, true), true);
  assert.equal(r.admit('https://e.test/report', final.url, final, true), false);
  assert.equal(r.admit('https://e.test/report', final.url, final, true), false); // same variant again
  assert.deepEqual(r.nextAlternate('https://e.test/report'), final);
  // final is crawled: later variants are duplicates.
  r.settle('https://e.test/report');
  assert.equal(r.admit('https://e.test/report', 'https://e.test/report?draft=2', { url: 'x', depth: 1 }, true), false);
  assert.equal(r.nextAlternate('https://e.test/report'), undefined);
  assert.equal(r.size, 1);
});

test('a variant found after every known one was refused is queued directly', () => {
  const r = new UrlReservations();
  assert.equal(r.admit('k', 'k?a', { url: 'k?a', depth: 1 }, true), true);
  assert.equal(r.nextAlternate('k'), undefined); // ?a refused, nothing else known
  assert.equal(r.admit('k', 'k?a', { url: 'k?a', depth: 2 }, true), false); // already refused
  assert.equal(r.admit('k', 'k?b', { url: 'k?b', depth: 2 }, true), true);
  assert.equal(r.admit('k', 'k?c', { url: 'k?c', depth: 2 }, true), false); // ?b is being checked
  assert.deepEqual(r.nextAlternate('k'), { url: 'k?c', depth: 2 });
});

test('non-tentative keys drop duplicates as before', () => {
  const r = new UrlReservations();
  assert.equal(r.admit('k', 'k?a', { url: 'k?a', depth: 1 }, false), true);
  assert.equal(r.admit('k', 'k?b', { url: 'k?b', depth: 1 }, false), false);
  assert.equal(r.nextAlternate('k'), undefined);
  assert.equal(r.admit('k', 'k?c', { url: 'k?c', depth: 1 }, false), false);
});

const fakeClock = () => {
  let now = 0;
  const sleeps: number[] = [];
  return {
    now: () => now,
    advance: (ms: number) => { now += ms; },
    sleeps,
    sleep: async (ms: number) => { sleeps.push(ms); now += ms; },
  };
};

test('HostThrottle spaces starts to one host by the delay, measured at start time', async () => {
  const c = fakeClock();
  const t = new HostThrottle(c.now, c.sleep);
  const starts: number[] = [];
  const go = async () => { assert.equal(await t.acquire('h', 1000, () => false), true); starts.push(c.now()); };
  await go();
  // A stall far past the delay: the next start may go at once...
  c.advance(5000);
  await go();
  // ...but the one right after it still waits a full delay.
  await go();
  assert.deepEqual(starts, [0, 5000, 6000]);
  // Other hosts and hosts without a delay are not held back.
  assert.equal(await t.acquire('other', 1000, () => false), true);
  assert.equal(await t.acquire('h', null, () => false), true);
  assert.equal(c.now(), 6000);
});

test('HostThrottle: concurrent waiters resuming together still start a delay apart', async () => {
  let now = 0;
  const timers: Array<{ at: number; resolve: () => void }> = [];
  const t = new HostThrottle(() => now, (ms) => new Promise((resolve) => timers.push({ at: now + ms, resolve })));
  const starts: number[] = [];
  const waiters = [0, 1, 2].map(() => t.acquire('h', 1000, () => false).then(() => starts.push(now)));
  await new Promise((r) => setImmediate(r));
  // Stall: the event loop comes back long after every reserved time.
  while (timers.length) {
    timers.sort((a, b) => a.at - b.at);
    const next = timers.shift()!;
    now = Math.max(now + 3000, next.at);
    next.resolve();
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all(waiters);
  assert.equal(starts.length, 3);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 1000, String(starts));
});

test('HostThrottle stops waiting on abort without recording a start', async () => {
  const c = fakeClock();
  const t = new HostThrottle(c.now, c.sleep);
  await t.acquire('h', 10000, () => false);
  let aborted = false;
  const p = t.acquire('h', 10000, () => aborted);
  aborted = true;
  assert.equal(await p, false);
  assert.ok(c.sleeps.length <= 1);
});

test('crawlConfigIdentity treats omitted and default options alike without changing the input', () => {
  const base = { mode: 'domain', limit: 10 };
  const withDefaults = { ...base, allowExternalLinks: false, ignoreQueryParameters: false, concurrency: 3 };
  assert.deepEqual(crawlConfigIdentity(withDefaults), base);
  assert.deepEqual(crawlConfigIdentity(base), base);
  assert.equal(withDefaults.allowExternalLinks, false);
  assert.deepEqual(crawlConfigIdentity({ ...base, allowExternalLinks: true, concurrency: 5 }), { ...base, allowExternalLinks: true, concurrency: 5 });
});
