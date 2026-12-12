import assert from 'node:assert/strict';
import { test } from 'node:test';
import { robotNameFor, searchReuseConflict } from '../src/utils/mcpRobotReuse';
import { validateScrapeOptions } from '../src/utils/scrapeOptions';

const normalized = (raw: unknown) => {
  const result = validateScrapeOptions(raw, { unknownKeys: 'reject', scope: 'page' });
  assert.equal(result.ok, true);
  return result.ok ? result.value : undefined;
};

test('omitted and empty scrape options give the same robot name', () => {
  const omitted = robotNameFor('Scrape', 'example.com', { url: 'u', formats: ['markdown'], scrape_options: normalized(undefined) });
  const empty = robotNameFor('Scrape', 'example.com', { url: 'u', formats: ['markdown'], scrape_options: normalized({}) });
  assert.equal(omitted, empty);
});

test('equivalent scrape options in a different key order give the same robot name', () => {
  const a = robotNameFor('Crawl', 'example.com', { crawlConfig: { scrapeOptions: normalized({ waitFor: 10, blockAds: true }) } });
  const b = robotNameFor('Crawl', 'example.com', { crawlConfig: { scrapeOptions: normalized({ blockAds: true, waitFor: 10 }) } });
  assert.equal(a, b);
  const c = robotNameFor('Crawl', 'example.com', { crawlConfig: { scrapeOptions: normalized({ blockAds: true, waitFor: 20 }) } });
  assert.notEqual(a, c);
});

test('a discover search ignores page options stored on the robot', () => {
  assert.equal(searchReuseConflict({ mode: 'discover', scrapeOptions: { waitFor: 1000 } }, { mode: 'discover' }), null);
});

test('a scrape search compares page options', () => {
  assert.equal(searchReuseConflict({ mode: 'scrape', scrapeOptions: { waitFor: 1000 } }, { mode: 'scrape', scrapeOptions: { waitFor: 1000 } }), null);
  assert.equal(searchReuseConflict({ mode: 'scrape', scrapeOptions: {} }, { mode: 'scrape' }), null);
  assert.match(searchReuseConflict({ mode: 'scrape', scrapeOptions: { waitFor: 1000 } }, { mode: 'scrape' })!, /different scrape options/);
});

test('a mode mismatch is reported as such', () => {
  assert.match(searchReuseConflict({ mode: 'scrape' }, { mode: 'discover' })!, /scrape mode, not discover mode/);
  assert.match(searchReuseConflict({}, { mode: 'discover' })!, /scrape mode/);
});

test('header order does not change the robot name', () => {
  const a = robotNameFor('Scrape', 'example.com', { scrape_options: normalized({ headers: { 'X-A': '1', 'X-B': '2' } }) });
  const b = robotNameFor('Scrape', 'example.com', { scrape_options: normalized({ headers: { 'X-B': '2', 'X-A': '1' } }) });
  assert.equal(a, b);
  const c = robotNameFor('Scrape', 'example.com', { scrape_options: normalized({ headers: { 'X-A': '2', 'X-B': '1' } }) });
  assert.notEqual(a, c);
  const order1 = robotNameFor('Scrape', 'example.com', { scrape_options: normalized({ includeTags: ['a', 'b'] }) });
  const order2 = robotNameFor('Scrape', 'example.com', { scrape_options: normalized({ includeTags: ['b', 'a'] }) });
  assert.notEqual(order1, order2);
});
