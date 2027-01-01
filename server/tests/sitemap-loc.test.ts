import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSitemapLoc } from '../../maxun-core/src/utils/sitemap.ts';

test('decodes the escaped characters of a sitemap URL', () => {
  assert.equal(parseSitemapLoc('https://shop.dev/list?cat=1&amp;page=2&amp;sort=new'), 'https://shop.dev/list?cat=1&page=2&sort=new');
  assert.equal(parseSitemapLoc('https://shop.dev/?a=1&#38;b=2&#x26;c=3'), 'https://shop.dev/?a=1&b=2&c=3');
  assert.equal(parseSitemapLoc('&lt;&gt;&quot;&apos;'), '<>"\'');
});

test('decodes each entity only once', () => {
  assert.equal(parseSitemapLoc('https://shop.dev/?q=a&amp;lt;b'), 'https://shop.dev/?q=a&lt;b');
});

test('takes a URL wrapped in CDATA literally', () => {
  assert.equal(parseSitemapLoc('<![CDATA[https://shop.dev/list?cat=1&page=2]]>'), 'https://shop.dev/list?cat=1&page=2');
  assert.equal(parseSitemapLoc('<![CDATA[https://shop.dev/?q=a&amp;b]]>'), 'https://shop.dev/?q=a&amp;b');
});

test('leaves everything else unchanged', () => {
  for (const url of ['', 'https://shop.dev/about', 'https://shop.dev/?a=1&b=2', 'https://shop.dev/?a=1&copy;=2', '&#0;&#x110000;']) {
    assert.equal(parseSitemapLoc(url), url);
  }
});

test('the crawl parses the URLs of the main and the nested sitemaps', () => {
  const source = readFileSync(new URL('../../maxun-core/src/interpret.ts', import.meta.url), 'utf8');
  assert.match(source, /\}, sitemapUrl\)\)\.map\(parseSitemapLoc\)/);
  assert.match(source, /\}, nestedUrl\)\)\.map\(parseSitemapLoc\)/);
});
