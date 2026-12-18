const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { chromium } = require('playwright-core');
const Interpreter = require('../build').default;

async function checkPagination(t, {
  listSelector,
  delay = 4500,
  pushState = false,
  batched = true,
  background = false,
  retry = false,
  temporaryEmpty = false,
  pollAfterClick = false,
  nextSelector = 'button',
}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://pager.test/**', async (route) => {
    if (route.request().url().endsWith('/poll')) return;
    if (route.request().url().endsWith('/failed')) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      return route.abort();
    }
    if (route.request().url().endsWith('/rows')) {
      await new Promise(resolve => setTimeout(resolve, delay));
      return route.fulfill({ contentType: 'text/html', body: '<li><span>e</span></li>' });
    }
    return route.fulfill({
      contentType: 'text/html',
      body: `<ul><li><span>a</span></li></ul><button>next</button>
        <script>
          window.clicks = 0;
          const list = document.querySelector('ul');
          if (${listSelector.includes('>>')}) {
            const host = document.createElement('div');
            host.id = 'host';
            list.replaceWith(host);
            host.attachShadow({ mode: 'open' }).append(list);
          }
          document.querySelector('button').onclick = async () => {
            window.clicks++;
            if (${pollAfterClick}) setTimeout(() => fetch('/poll'), 4000);
            if (${retry} && window.clicks === 1) {
              await fetch('/failed').catch(() => {});
              return;
            }
            if (window.clicks > ${retry ? 2 : 1}) return;
            if (${temporaryEmpty}) {
              const original = list.innerHTML;
              list.replaceChildren();
              await new Promise(resolve => setTimeout(resolve, 1000));
              list.innerHTML = original;
              await new Promise(resolve => setTimeout(resolve, 16000));
            }
            if (${pushState}) history.pushState({}, '', '/second');
            const rows = '<li><span>b</span></li><li><span>c</span></li><li><span>d</span></li>';
            if (${batched}) list.innerHTML = rows;
            const response = await fetch('/rows');
            list.innerHTML = rows + await response.text();
            document.querySelector('button').remove();
          };
        </script>`,
    });
  });

  const list = {
    listSelector,
    fields: { value: { selector: 'span', attribute: 'innerText' } },
    limit: 5,
    pagination: { type: 'clickNext', selector: nextSelector },
  };
  const workflow = [{ where: {}, what: [
    { action: 'goto', args: ['https://pager.test/'] },
    { action: 'scrapeList', args: [list] },
  ] }];
  let output;
  const interpreter = new Interpreter({ workflow }, {
    maxRepeats: 1,
    serializableCallback: async data => {
      if (background && !output) {
        const started = page.waitForRequest('**/poll');
        await page.evaluate(() => { void fetch('/poll'); });
        await started;
      }
      output = data;
    },
    binaryCallback: () => {},
  });
  await interpreter.run(page);
  const rows = Object.values(output.scrapeList)[0];
  assert.deepEqual(rows.map(row => row.value), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(await page.evaluate(() => window.clicks), retry ? 2 : 1);
}

for (const selector of ['li', '/html/body/ul/li', 'div#host >> li']) {
  test(`clicknext collects batched rows with one click using ${selector}`, { timeout: 30000 }, async (t) => {
    await checkPagination(t, { listSelector: selector });
  });
}

test('clicknext waits for slow requests before reading or retrying', { concurrency: true }, async (t) => {
  await Promise.all([false, true].map(pushState =>
    t.test(pushState ? 'after pushstate' : 'at the same url', { timeout: 35000 }, async (t) => {
      await checkPagination(t, { listSelector: 'li', delay: 20000, pushState, batched: false });
    })
  ));
});

test('only tracked requests can clear a pending fetch', () => {
  const page = new EventEmitter();
  const interpreter = new Interpreter({ workflow: [] });
  const pending = interpreter.ensurePageListeners(page);
  const fetch = { resourceType: () => 'fetch' };
  const xhr = { resourceType: () => 'xhr' };
  page.emit('request', fetch);
  page.emit('requestfinished', xhr);
  assert.equal(pending.size, 1);
  page.emit('request', xhr);
  page.emit('requestfailed', fetch);
  assert.equal(pending.size, 1);
  page.emit('requestfinished', xhr);
  assert.equal(pending.size, 0);
});

test('clicknext ignores a long poll already running before the click', { timeout: 30000 }, async (t) => {
  await checkPagination(t, { listSelector: 'li', background: true, delay: 500 });
});

test('clicknext ignores a poll that starts after the click', { timeout: 30000 }, async (t) => {
  await checkPagination(t, { listSelector: 'li', pollAfterClick: true, delay: 5000 });
});

test('clicknext finds an absolute xpath next button', { timeout: 30000 }, async (t) => {
  await checkPagination(t, { listSelector: 'li', nextSelector: '/html/body/button', delay: 500 });
});

test('clicknext retries after a failed fetch leaves the rows unchanged', { timeout: 30000 }, async (t) => {
  await checkPagination(t, { listSelector: 'li', retry: true, delay: 500 });
});

test('clicknext avoids a second click after a temporary empty list', { timeout: 35000 }, async (t) => {
  await checkPagination(t, { listSelector: 'li', temporaryEmpty: true, delay: 0 });
});
