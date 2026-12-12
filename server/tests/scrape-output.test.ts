import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasRequestedScrapeOutput, noScrapeOutputError } from '../src/utils/output-validation';

test('a rawHtml-only scrape whose capture failed has no output', () => {
  assert.equal(hasRequestedScrapeOutput(['rawHtml'], {}, {}), false);
});

test('a mixed-format scrape is valid when another requested format succeeded', () => {
  assert.equal(hasRequestedScrapeOutput(['rawHtml', 'markdown'], { markdown: [{ content: '# Title' }] }, {}), true);
  assert.equal(hasRequestedScrapeOutput(['rawHtml', 'screenshot-visible'], {}, { 'screenshot-visible': { data: 'x', mimeType: 'image/png' } }), true);
  assert.equal(hasRequestedScrapeOutput(['links', 'text'], { links: [{ url: 'https://example.com' }] }, {}), true);
});

test('empty or whitespace content does not count as output', () => {
  assert.equal(hasRequestedScrapeOutput(['html'], { html: [{ content: '' }] }, {}), false);
  assert.equal(hasRequestedScrapeOutput(['rawHtml'], { rawHtml: [{ content: '   ' }] }, {}), false);
  assert.equal(hasRequestedScrapeOutput(['links'], { links: [] }, {}), false);
});

test('output for a format that was not requested does not count', () => {
  assert.equal(hasRequestedScrapeOutput(['rawHtml'], { markdown: [{ content: 'x' }] }, { 'screenshot-visible': {} }), false);
});

test('a successful smart query counts, a failed one does not', () => {
  assert.equal(hasRequestedScrapeOutput(['rawHtml'], { promptResult: [{ content: 'answer', steps: [], success: true }] }, {}), true);
  assert.equal(hasRequestedScrapeOutput(['rawHtml'], { promptResult: [{ content: 'Smart query failed: x', steps: [] }] }, {}), false);
});

test('the failure message names the requested formats', () => {
  assert.match(noScrapeOutputError(['rawHtml', 'links']).message, /rawHtml, links/);
});
