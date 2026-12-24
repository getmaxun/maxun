import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMarkdown } from '../src/markdownify/markdown';

const base = 'https://example.com/docs/page';

test('resolves a relative link that carries a full URL in its query', async () => {
  const markdown = await parseMarkdown('<p><a href="/login?next=https://example.com/account">Sign in</a></p>', base);
  assert.equal(markdown, '[Sign in](https://example.com/login?next=https://example.com/account)');
});

test('resolves a relative image path that carries a full URL', async () => {
  const markdown = await parseMarkdown('<p><img src="/cdn-cgi/image/width=640/https://images.example.org/a.jpg" alt="Chart"></p>', base);
  assert.equal(markdown, '![Chart](https://example.com/cdn-cgi/image/width=640/https://images.example.org/a.jpg)');
});

test('leaves links that already have a scheme unchanged', async () => {
  for (const href of ['https://Example.org', 'mailto:hi@example.org', 'tel:+15550100', 'sms:+15550100']) {
    const markdown = await parseMarkdown(`<p><a href="${href}">Contact</a></p>`, base);
    assert.equal(markdown, `[Contact](${href})`);
  }
});
