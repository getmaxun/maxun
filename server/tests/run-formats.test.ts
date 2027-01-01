import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTextAndLinks } from '../src/utils/runFormats.ts';

const urls = ['https://example.com/a', 'https://example.com/b'];

test('robot runs expose the first text capture and ordered link URLs', () => {
  const output = {
    text: [{ content: 'Page text' }, { content: 'Second capture' }],
    links: urls.map(url => ({ url })),
  };
  assert.deepEqual(runTextAndLinks(output), { text: 'Page text', links: urls });
});

test('SDK runs also read nested scrape output, preferring top-level captures', () => {
  const scrape = { text: [{ content: 'Nested' }], links: [{ url: urls[0] }] };
  assert.deepEqual(runTextAndLinks({ scrape }), { text: 'Nested', links: [urls[0]] });
  assert.deepEqual(runTextAndLinks({ scrape, text: [{ content: 'Top' }], links: [] }),
    { text: 'Top', links: [] });
});

test('document runs preserve links stored as URL strings', () => {
  assert.deepEqual(runTextAndLinks({ links: urls }).links, urls);
});

test('missing and empty captures keep their defaults', () => {
  for (const output of [null, undefined, {}, { text: [], links: null }]) {
    assert.deepEqual(runTextAndLinks(output), { text: undefined, links: undefined });
  }
  assert.deepEqual(runTextAndLinks({ text: null, links: [null, {}] }), { text: undefined, links: [] });
});
