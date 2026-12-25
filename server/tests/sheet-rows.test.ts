import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toSheetRows } from '../src/utils/sheetRows.ts';

test('keeps values under their own header when a row is missing a field', () => {
  const { headers, rows } = toSheetRows([
    { name: 'Laptop', price: '$999', rating: '4.5' },
    { name: 'Mouse', rating: '4.1' },
  ]);
  assert.deepEqual(headers, ['name', 'price', 'rating']);
  assert.deepEqual(rows, [
    ['Laptop', '$999', '4.5'],
    ['Mouse', '', '4.1'],
  ]);
});

test('includes fields that only appear in later rows', () => {
  const { headers, rows } = toSheetRows([
    { metadata: '{}', error: 'Timeout', scrapedAt: '10:00' },
    { metadata: '{}', text: 'Hello', scrapedAt: '10:01' },
  ]);
  assert.deepEqual(headers, ['metadata', 'error', 'scrapedAt', 'text']);
  assert.deepEqual(rows, [
    ['{}', 'Timeout', '10:00', ''],
    ['{}', '', '10:01', 'Hello'],
  ]);
});

test('keeps 0 and false', () => {
  assert.deepEqual(toSheetRows([{ count: 0, inStock: false, note: null }]).rows, [[0, false, '']]);
});

test('keeps the sheet column order and adds new fields at the end', () => {
  const { headers, rows } = toSheetRows([{ price: '$5', name: 'Pen', stock: 3 }], ['name', 'rating', 'price']);
  assert.deepEqual(headers, ['name', 'rating', 'price', 'stock']);
  assert.deepEqual(rows, [['Pen', '', '$5', 3]]);
});

test('leaves a missing field empty when its name is an object method', () => {
  assert.deepEqual(toSheetRows([{ toString: 'a' }, {}]).rows, [['a'], ['']]);
});
