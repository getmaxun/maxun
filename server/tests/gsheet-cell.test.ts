import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limitSheetCell } from '../src/workflow-management/integrations/gsheetCell.ts';

const LIMIT = 50_000;
const MARK = '\n[truncated]';

test('leaves values that fit in a cell unchanged', () => {
  assert.equal(limitSheetCell('hello'), 'hello');
  assert.equal(limitSheetCell('a'.repeat(LIMIT)), 'a'.repeat(LIMIT));
  assert.equal(limitSheetCell(''), '');
  assert.equal(limitSheetCell(42), 42);
  assert.equal(limitSheetCell(true), true);
  assert.equal(limitSheetCell(null), null);
  assert.equal(limitSheetCell({ url: 'https://example.com', n: 1 }), '{"url":"https://example.com","n":1}');
  assert.equal(limitSheetCell(['a', 'b']), '["a","b"]');
});

test('truncates text longer than 50000 characters', () => {
  const html = '<p>page</p>' + 'x'.repeat(LIMIT);
  const out = limitSheetCell(html);
  assert.equal(typeof out, 'string');
  const text = out as string;
  assert.equal(text.length, LIMIT);
  assert.ok(text.endsWith(MARK));
  assert.equal(text.slice(0, 11), '<p>page</p>');
  assert.equal(text.slice(0, LIMIT - MARK.length), html.slice(0, LIMIT - MARK.length));
});

test('truncates a value whose JSON exceeds 50000 characters', () => {
  const value = { html: 'y'.repeat(LIMIT) };
  const raw = JSON.stringify(value);
  assert.ok(raw.length > LIMIT);
  const out = limitSheetCell(value) as string;
  assert.equal(out.length, LIMIT);
  assert.ok(out.endsWith(MARK));
  assert.equal(out.slice(0, LIMIT - MARK.length), raw.slice(0, LIMIT - MARK.length));
});
