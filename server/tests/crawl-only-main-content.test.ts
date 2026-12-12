import assert from 'node:assert/strict';
import { test } from 'node:test';
import { processRobotOutputFormats } from '../src/utils/output-post-processor';

const html = '<html><body><nav>Site navigation links</nav><main><h1>Article</h1><p>Body text of the article.</p></main><footer>Footer text</footer></body></html>';
const page = (url: string, onlyMainContent?: boolean) => ({
  metadata: { url },
  html,
  ...(onlyMainContent !== undefined ? { onlyMainContent } : {}),
});

test("each crawl page is converted with its own action's onlyMainContent", async () => {
  const crawl = { 'Crawl Results': [page('https://a.test/1', false), page('https://a.test/2', true)] };
  const out = await processRobotOutputFormats({
    robotType: 'crawl',
    outputFormats: ['markdown'],
    scrapeOptions: { onlyMainContent: true },
    categorizedOutput: { crawl, search: {} },
  });
  const [full, main] = (out.categorizedOutput.crawl as any)['Crawl Results'];
  assert.match(full.markdown, /Site navigation links/);
  assert.doesNotMatch(main.markdown, /Site navigation links/);
  assert.equal('onlyMainContent' in full, false);
  assert.equal('onlyMainContent' in main, false);
});

test('results without a recorded setting fall back to the robot options', async () => {
  const crawl = { 'Crawl Results': [page('https://a.test/1')] };
  const out = await processRobotOutputFormats({
    robotType: 'crawl',
    outputFormats: ['markdown'],
    scrapeOptions: { onlyMainContent: false },
    categorizedOutput: { crawl, search: {} },
  });
  assert.match((out.categorizedOutput.crawl as any)['Crawl Results'][0].markdown, /Site navigation links/);
});

test('search results use their own setting too', async () => {
  const search = { 'Search Results': { mode: 'scrape', results: [page('https://a.test/1', false)] } };
  const out = await processRobotOutputFormats({
    robotType: 'search',
    outputFormats: ['markdown'],
    scrapeOptions: { onlyMainContent: true },
    categorizedOutput: { crawl: {}, search },
  });
  const [result] = (out.categorizedOutput.search as any)['Search Results'].results;
  assert.match(result.markdown, /Site navigation links/);
  assert.equal('onlyMainContent' in result, false);
});
