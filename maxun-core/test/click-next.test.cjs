const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright-core');
const Interpreter = require('../build').default;

async function checkBatchedRows(t, listSelector) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://pager.test/**', async (route) => {
    if (route.request().url().endsWith('/rows')) {
      await new Promise(resolve => setTimeout(resolve, 4500));
      return route.fulfill({ contentType: 'text/html', body: '<li><span>e</span></li>' });
    }
    return route.fulfill({
      contentType: 'text/html',
      body: `<ul><li><span>a</span></li></ul><button>next</button>
        <script>
          window.clicks = 0;
          document.querySelector('button').onclick = async () => {
            window.clicks++;
            const list = document.querySelector('ul');
            list.innerHTML = '<li><span>b</span></li><li><span>c</span></li><li><span>d</span></li>';
            document.querySelector('button').remove();
            const response = await fetch('/rows');
            list.insertAdjacentHTML('beforeend', await response.text());
          };
        </script>`,
    });
  });

  const list = {
    listSelector,
    fields: { value: { selector: 'span', attribute: 'innerText' } },
    limit: 5,
    pagination: { type: 'clickNext', selector: 'button' },
  };
  const workflow = [{ where: {}, what: [
    { action: 'goto', args: ['https://pager.test/'] },
    { action: 'scrapeList', args: [list] },
  ] }];
  let output;
  const interpreter = new Interpreter({ workflow }, {
    maxRepeats: 1,
    serializableCallback: data => { output = data; },
    binaryCallback: () => {},
  });
  await interpreter.run(page);
  const rows = Object.values(output.scrapeList)[0];
  assert.deepEqual(rows.map(row => row.value), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(await page.evaluate(() => window.clicks), 1);
}

for (const selector of ['li', '/html/body/ul/li']) {
  test(`clicknext collects batched rows with one click using ${selector}`, { timeout: 30000 }, async (t) => {
    await checkBatchedRows(t, selector);
  });
}
