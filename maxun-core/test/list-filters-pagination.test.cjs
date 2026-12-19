const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright-core');
const Interpreter = require('../build').default;

// six loads bring only rows that the filter drops, the seventh brings matches.
const page = `<style>li { height: 400px; }</style><ul></ul><button>more</button>
<script>
  let loads = 0;
  const add = prefix => {
    for (let i = 1; i <= 3; i++) {
      document.querySelector('ul').insertAdjacentHTML('beforeend', '<li><span>' + prefix + '-' + loads + '-' + i + '</span></li>');
    }
  };
  add('skip');
  document.querySelector('button').onclick = () => {
    loads++;
    add(loads < 7 ? 'skip' : 'match');
    if (loads === 7) document.querySelector('button').remove();
  };
</script>`;

test('load more keeps going while loads bring only filtered rows', { timeout: 120000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXE });
  t.after(() => browser.close());
  const tab = await browser.newPage();
  await tab.route('https://list.test/', route => route.fulfill({ contentType: 'text/html', body: page }));

  const list = {
    listSelector: 'ul > li',
    fields: { value: { selector: 'span', attribute: 'innerText', filter: { type: 'startsWith', value: 'match' } } },
    limit: 10,
    pagination: { type: 'clickLoadMore', selector: 'button' },
  };
  let output;
  const interpreter = new Interpreter({ workflow: [{ where: {}, what: [
    { action: 'goto', args: ['https://list.test/'] },
    { action: 'scrapeList', args: [list] },
  ] }] }, { maxRepeats: 1, serializableCallback: data => { output = data; }, binaryCallback: () => {} });
  await interpreter.run(tab);

  const rows = Object.values(output.scrapeList)[0];
  assert.deepEqual(rows.map(row => row.value), ['match-7-1', 'match-7-2', 'match-7-3']);
});
