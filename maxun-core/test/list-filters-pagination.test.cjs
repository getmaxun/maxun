const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright-core');
const Interpreter = require('../build').default;

// six loads bring only rows that the filter drops, the seventh brings matches.
async function loadMoreUntilMatch(t, { list, row, listSelector, selector }) {
  const html = `<style>li, tr { height: 400px; display: block; }</style>${list}<button>more</button>
  <script>
    const target = document.querySelector('ul, tbody');
    let loads = 0;
    const add = prefix => {
      for (let i = 1; i <= 3; i++) target.insertAdjacentHTML('beforeend', ${JSON.stringify(row)}.replace('VALUE', prefix + '-' + loads + '-' + i));
    };
    add('skip');
    document.querySelector('button').onclick = () => {
      loads++;
      add(loads < 7 ? 'skip' : 'match');
      if (loads === 7) document.querySelector('button').remove();
    };
  </script>`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://list.test/', route => route.fulfill({ contentType: 'text/html', body: html }));

  const config = {
    listSelector,
    fields: { value: { selector, attribute: 'innerText', filter: { type: 'startsWith', value: 'match' } } },
    limit: 10,
    pagination: { type: 'clickLoadMore', selector: 'button' },
  };
  let output;
  const interpreter = new Interpreter({ workflow: [{ where: {}, what: [
    { action: 'goto', args: ['https://list.test/'] },
    { action: 'scrapeList', args: [config] },
  ] }] }, { maxRepeats: 1, serializableCallback: data => { output = data; }, binaryCallback: () => {} });
  await interpreter.run(page);

  const rows = Object.values(output.scrapeList)[0];
  assert.deepEqual(rows.map(row => row.value), ['match-7-1', 'match-7-2', 'match-7-3']);
}

test('load more keeps going while loads bring only filtered rows', { timeout: 120000 }, async (t) => {
  await loadMoreUntilMatch(t, { list: '<ul></ul>', row: '<li><span>VALUE</span></li>', listSelector: 'ul > li', selector: 'span' });
});

test('load more counts appended rows of a table list', { timeout: 120000 }, async (t) => {
  await loadMoreUntilMatch(t, { list: '<table><tbody></tbody></table>', row: '<tr><td class="value">VALUE</td></tr>', listSelector: 'table', selector: 'td.value' });
});
