const assert = require('node:assert/strict');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright-core');

const links = ['/about', '/product-1', '/blog', '/product-2', '/product-3']
  .map(href => `<li><a href="https://shop.test${href}">${href.slice(1)}</a></li>`).join('');
const rows = ['Apple 1.20', 'Pear 0.80', 'Plum 1.20']
  .map(row => `<tr><td class="name">${row.split(' ')[0]}</td><td class="price">${row.split(' ')[1]}</td></tr>`).join('');

let browser;
let page;

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_EXE });
  page = await browser.newPage();
  await page.setContent(`<ul>${links}</ul><table><tbody>${rows}</tbody></table><ol><li>none</li><li><a>B</a></li></ol>`);
  await page.addScriptTag({ path: path.join(__dirname, '../src/browserSide/scraper.js') });
});

after(() => browser.close());

const scrape = config => page.evaluate(cfg => window.scrapeList(cfg), config);
const link = (selector, filter) => ({ link: { selector, attribute: 'href', filter } });

test('keeps only rows that pass the filter and counts the limit on kept rows', async () => {
  const filter = { type: 'startsWith', value: 'https://shop.test/product-' };
  const result = await scrape({ listSelector: '//ul/li', fields: link('//ul/li/a', filter), limit: 2 });
  assert.deepEqual(result.map(row => row.link), ['https://shop.test/product-1', 'https://shop.test/product-2']);
});

test('supports each filter type on css lists', async () => {
  const cases = {
    contains: ['product-1', 'product-2', 'product-3'],
    notContains: ['about', 'blog'],
    startsWith: ['blog'],
    endsWith: ['product-3'],
  };
  const values = { contains: 'product', notContains: 'product', startsWith: 'bl', endsWith: '-3' };
  for (const [type, expected] of Object.entries(cases)) {
    const fields = { text: { selector: 'a', attribute: 'innerText', filter: { type, value: values[type] } } };
    const result = await scrape({ listSelector: 'ul > li', fields, limit: 10 });
    assert.deepEqual(result.map(row => row.text), expected, type);
  }
});

test('filters table rows', async () => {
  const fields = {
    name: { selector: 'td.name', attribute: 'innerText' },
    price: { selector: 'td.price', attribute: 'innerText', filter: { type: 'endsWith', value: '1.20' } },
  };
  const result = await scrape({ listSelector: 'table', fields, limit: 10 });
  assert.deepEqual(result.map(row => row.name), ['Apple', 'Plum']);
});

test('checks filters on fields outside the table too', async () => {
  const fields = {
    name: { selector: 'td.name', attribute: 'innerText' },
    note: { selector: 'p.note', attribute: 'innerText', filter: { type: 'contains', value: 'sale' } },
  };
  assert.deepEqual(await scrape({ listSelector: 'table', fields, limit: 10 }), []);
});

test('reads a filtered field from the row when its sample sits outside the table', async () => {
  const tab = await browser.newPage();
  await tab.setContent(`<table><caption><span class="price">sale</span></caption><tbody>${rows}</tbody></table>`);
  await tab.addScriptTag({ path: path.join(__dirname, '../src/browserSide/scraper.js') });
  const fields = {
    name: { selector: 'td.name', attribute: 'innerText' },
    price: { selector: '.price', attribute: 'innerText', filter: { type: 'endsWith', value: '1.20' } },
  };
  const result = await tab.evaluate(cfg => window.scrapeList(cfg), { listSelector: 'table', fields, limit: 10 });
  assert.deepEqual(result.map(row => row.name), ['Apple', 'Plum']);
  await tab.close();
});

const scrapeOn = async (html, config) => {
  const tab = await browser.newPage();
  await tab.setContent(html);
  await tab.addScriptTag({ path: path.join(__dirname, '../src/browserSide/scraper.js') });
  const result = await tab.evaluate(cfg => window.scrapeList(cfg), config);
  await tab.close();
  return result;
};
const captionTable = (caption, body) => `<table><caption><span class="price">${caption}</span></caption><tbody>${body}</tbody></table>`;
const priceFilter = { selector: '.price', attribute: 'innerText', filter: { type: 'endsWith', value: '1.20' } };

test('keeps a matching row whose other fields are missing', async () => {
  const html = captionTable('sale', '<tr><td class="price">1.20</td><td class="name">Apple</td></tr><tr><td class="price">1.20</td></tr>');
  const fields = { name: { selector: 'td.name', attribute: 'innerText' }, price: priceFilter };
  const result = await scrapeOn(html, { listSelector: 'table', fields, limit: 10 });
  assert.deepEqual(result, [{ price: '1.20', name: 'Apple' }, { price: '1.20' }]);
});

test('applies one limit across table and non-table rows', async () => {
  const html = captionTable('1.20', '<tr><td class="name">Apple</td><td class="price">1.20</td></tr>');
  const fields = { name: { selector: 'td.name', attribute: 'innerText' }, price: priceFilter };
  assert.equal((await scrapeOn(html, { listSelector: 'table', fields, limit: 1 })).length, 1);
});

test('an empty non-table row does not borrow the table row value', async () => {
  const fields = {
    name: { selector: 'td.name', attribute: 'innerText', filter: { type: 'contains', value: 'Apple' } },
    note: { selector: 'p.note', attribute: 'innerText' },
  };
  const html = '<table><tbody><tr><td class="name">Apple</td></tr></tbody></table>';
  assert.deepEqual(await scrapeOn(html, { listSelector: 'table', fields, limit: 10 }), [{ name: 'Apple' }]);
});

test('a missing field named like an object method counts as empty', async () => {
  const fields = {
    text: { selector: 'a', attribute: 'innerText' },
    toString: { selector: 'em.missing', attribute: 'innerText', filter: { type: 'contains', value: 'function' } },
  };
  assert.deepEqual(await scrape({ listSelector: 'ul > li', fields, limit: 10 }), []);
});

test('a limit of 0 returns no table rows with a filter', async () => {
  const fields = { price: { selector: 'td.price', attribute: 'innerText', filter: { type: 'contains', value: '1' } } };
  assert.deepEqual(await scrape({ listSelector: 'table', fields, limit: 0 }), []);
});

test('lists without a filter are unchanged', async () => {
  const result = await scrape({ listSelector: '//ul/li', fields: link('//ul/li/a'), limit: 2 });
  assert.deepEqual(result.map(row => row.link), ['https://shop.test/about', 'https://shop.test/product-1']);
  const text = { text: { selector: 'a', attribute: 'innerText' } };
  assert.deepEqual(await scrape({ listSelector: '//ol/li', fields: text, limit: 1 }), []);
  const filtered = { text: { ...text.text, filter: { type: 'contains', value: 'B' } } };
  assert.deepEqual(await scrape({ listSelector: '//ol/li', fields: filtered, limit: 1 }), [{ text: 'B' }]);
});
