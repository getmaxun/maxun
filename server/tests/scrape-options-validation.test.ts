import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkWorkflowPageWaitBudget,
  scrapeTimeoutBudget,
  validateConfigScrapeOptions,
  validateScrapeOptions,
  validateWorkflowScrapeOptions,
} from '../src/utils/scrapeOptions';
import { normalizeScrapeOptions } from '../../maxun-core/src/utils/scrapeOptions';

test('a __proto__ header name is rejected, not silently dropped', () => {
  const input = JSON.parse('{"headers":{"__proto__":"x","X-Api-Key":"k"}}');
  const result = validateScrapeOptions(input, { unknownKeys: 'reject' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /__proto__/);
});

test('ordinary header names are kept as own properties', () => {
  const result = validateScrapeOptions({ headers: { 'X-Api-Key': 'k', constructor: 'c' } }, { unknownKeys: 'reject' });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(Object.entries(result.value!.headers!), [['X-Api-Key', 'k'], ['constructor', 'c']]);
});

test('the engine normalizer applies the same header-name rule', () => {
  const out = normalizeScrapeOptions(JSON.parse('{"headers":{"__proto__":"x","X-Api-Key":"k"}}'), false);
  assert.deepEqual(out.headers, { 'X-Api-Key': 'k' });
  assert.equal(normalizeScrapeOptions(JSON.parse('{"headers":{"__proto__":"x"}}'), false).headers, undefined);
});

for (const action of ['crawl', 'search']) {
  test(`non-array ${action} args are a validation error, not an exception`, () => {
    const workflow = [{ where: {}, what: [{ action, args: { 0: { limit: 1, scrapeOptions: { waitFor: 1 } } } }] }];
    const result = validateWorkflowScrapeOptions(workflow, { unknownKeys: 'strip' });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.field, `${action}.args`);
  });
}

test('array args are still normalized', () => {
  const workflow = [{ where: {}, what: [{ action: 'crawl', args: [{ limit: 2, scrapeOptions: { waitFor: '5', bogus: 1 } }, 'extra'] }] }];
  const result = validateWorkflowScrapeOptions(workflow, { unknownKeys: 'strip' });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.value[0].what[0].args, [{ limit: 2, scrapeOptions: { waitFor: 5 } }, 'extra']);
});

test('per-page waits that cannot fit in the run time limit are rejected up front', () => {
  const result = validateConfigScrapeOptions({ limit: 11, scrapeOptions: { waitFor: 60000 } }, 'crawlConfig', { unknownKeys: 'reject' });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.field, 'crawlConfig.scrapeOptions.waitFor');
    assert.match(result.error, /600s run time limit/);
  }
  assert.equal(validateConfigScrapeOptions({ limit: 9, scrapeOptions: { waitFor: 60000 } }, 'crawlConfig', { unknownKeys: 'reject' }).ok, true);
  assert.equal(validateConfigScrapeOptions({ limit: 10, scrapeOptions: { waitFor: 60000 } }, 'crawlConfig', { unknownKeys: 'reject' }).ok, false);
});

test('search waits count only when result pages are scraped', () => {
  const opts = { unknownKeys: 'reject' as const };
  assert.equal(validateConfigScrapeOptions({ query: 'q', mode: 'discover', limit: 50, scrapeOptions: { waitFor: 60000 } }, 'searchConfig', opts).ok, true);
  assert.equal(validateConfigScrapeOptions({ query: 'q', mode: 'scrape', limit: 50, scrapeOptions: { waitFor: 60000 } }, 'searchConfig', opts).ok, false);
  assert.equal(validateConfigScrapeOptions({ query: 'q', limit: 50, scrapeOptions: { waitFor: 60000 } }, 'searchConfig', opts).ok, false);
});

test('a limit update that breaks the wait budget is caught', () => {
  const workflow = [{ where: {}, what: [{ action: 'crawl', args: [{ limit: 5, scrapeOptions: { waitFor: 60000 } }] }] }];
  assert.equal(checkWorkflowPageWaitBudget(workflow).ok, true);
  workflow[0].what[0].args[0].limit = 20;
  assert.equal(checkWorkflowPageWaitBudget(workflow).ok, false);
});

test('the scrape budget covers sequential navigations and a selector wait that never matches', () => {
  for (const timeout of [1000, 30000, 60000, 120000]) {
    for (const waitFor of [0, 60000]) {
      const options = { timeout, waitForSelector: '#never', waitFor };
      // goto + fallback goto + 5xx retry (2.5s pause), full selector timeout,
      // waitFor, and up to ~20s of fixed settle / screenshot waits.
      const worstCase = 3 * timeout + 2500 + timeout + waitFor + 20000;
      assert.ok(scrapeTimeoutBudget(options) > worstCase, `timeout ${timeout}, waitFor ${waitFor}`);
    }
  }
  assert.equal(scrapeTimeoutBudget({}), 122500);
  assert.ok(scrapeTimeoutBudget({ timeout: 1000 }) >= 120000);
});

test('a fractional limit counts the pages the engine would open', () => {
  const opts = { unknownKeys: 'reject' as const };
  assert.equal(validateConfigScrapeOptions({ limit: 10.5, scrapeOptions: { waitFor: 60000 } }, 'crawlConfig', opts).ok, false);
  assert.equal(validateConfigScrapeOptions({ limit: '9', scrapeOptions: { waitFor: 60000 } }, 'crawlConfig', opts).ok, true);
});

test('an update can lower the limit after replacing the workflow', () => {
  const workflow = [{ where: {}, what: [{ action: 'crawl', args: [{ limit: 20, scrapeOptions: { waitFor: 60000 } }] }] }];
  assert.equal(validateWorkflowScrapeOptions(workflow, { unknownKeys: 'reject' }).ok, false);
  const validated = validateWorkflowScrapeOptions(workflow, { unknownKeys: 'reject', skipWaitBudget: true });
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  validated.value[0].what[0].args[0].limit = 5;
  assert.equal(checkWorkflowPageWaitBudget(validated.value).ok, true);
});

test('search waits are counted only in a mode that opens result pages', () => {
  const opts = { unknownKeys: 'strip' as const };
  const discover = { query: 'q', mode: 'discover', outputFormats: ['html'], limit: 10.5, scrapeOptions: { waitFor: 60000 } };
  assert.equal(validateConfigScrapeOptions(discover, 'searchConfig', opts).ok, true);
  assert.equal(validateConfigScrapeOptions({ ...discover, mode: 'scrape' }, 'searchConfig', opts).ok, false);
  assert.equal(validateConfigScrapeOptions({ ...discover, mode: 'scrape', limit: 9 }, 'searchConfig', opts).ok, true);
  assert.equal(validateConfigScrapeOptions({ limit: 10.5, scrapeOptions: { waitFor: 60000 } }, 'crawlConfig', opts).ok, false);
});
