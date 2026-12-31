import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMarkdown } from '../src/markdownify/markdown';

test('keeps list items after an unpaired bracket in the text', async () => {
  const markdown = await parseMarkdown('<ul><li>Opacity in [0, 1)</li><li>Scale</li><li>Angle</li></ul>');
  assert.equal(markdown, '-   Opacity in \\[0, 1)\n-   Scale\n-   Angle');
});

test('keeps a table whose header has an unpaired bracket', async () => {
  const markdown = await parseMarkdown(
    '<table><thead><tr><th>Score [0, 1)</th><th>Grade</th></tr></thead>' +
    '<tbody><tr><td>0.9</td><td>A</td></tr><tr><td>0.5</td><td>C</td></tr></tbody></table>'
  );
  assert.equal(markdown, [
    '| Score \\[0, 1) | Grade |',
    '| --- | --- |',
    '| 0.9 | A   |',
    '| 0.5 | C   |',
  ].join('\n'));
});

test('keeps list items after a backslash and an unpaired bracket', async () => {
  const markdown = await parseMarkdown('<ul><li>C:\\[temp</li><li>Next</li></ul>');
  assert.equal(markdown, '-   C:\\\\\\[temp\n-   Next');
});

test('still escapes a line break inside an image label', async () => {
  const markdown = await parseMarkdown('<p><img src="https://example.com/a.png" alt="first\nsecond"></p>');
  assert.equal(markdown, '![first\\\nsecond](https://example.com/a.png)');
});
