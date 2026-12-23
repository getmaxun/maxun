import assert from 'node:assert/strict';
import { test, TestContext } from 'node:test';
import Airtable from 'airtable';
import axios from 'axios';
import Robot from '../src/models/Robot';
import { writeDataToAirtable } from '../src/workflow-management/integrations/airtable';

const REQUIRED_OPTIONS: Record<string, string[]> = {
  number: ['precision'],
  checkbox: ['icon', 'color'],
  multipleSelects: ['choices'],
  multipleRecordLinks: ['linkedTableId'],
};

// Empty table that, like Airtable, refuses fields without their required options
// and records that use a field the table does not have.
function simulateAirtable(t: TestContext) {
  const fields: Record<string, any> = {};
  const records: any[] = [];

  t.mock.method(console, 'log', () => {});
  t.mock.method(Robot, 'findOne', async () => ({ get: () => 'token' }) as any);
  t.mock.method(axios, 'post', async (_url: string, field: any) => {
    const missing = (REQUIRED_OPTIONS[field.type] || []).filter(name => field.options?.[name] === undefined);
    if (missing.length > 0) {
      throw Object.assign(new Error('Invalid options'), { response: { status: 422 } });
    }
    fields[field.name] = field;
    return { data: field };
  });

  const table = {
    select: () => ({ all: async () => [], firstPage: async () => [] }),
    create: async (batch: any[]) => {
      for (const record of batch) {
        const unknown = Object.keys(record.fields).find(name => !fields[name]);
        if (unknown) throw new Error(`Unknown field name: "${unknown}"`);
        records.push(record.fields);
      }
    },
  };
  t.mock.method(Airtable.prototype, 'base', () => (() => table) as any);

  return { fields, records };
}

const write = (rows: any[]) => writeDataToAirtable('robot', 'base', 'Table', 'tbl', rows);

test('crawl results are written to an empty table', async (t) => {
  const { fields, records } = simulateAirtable(t);
  await write([
    { url: 'https://example.com/', wordCount: 120, links: ['https://example.com/a', 'https://example.com/b'] },
    { url: 'https://example.com/a', wordCount: 80, links: [] },
  ]);

  assert.deepEqual(fields.wordCount, { name: 'wordCount', type: 'number', options: { precision: 0 } });
  assert.deepEqual(fields.links, { name: 'links', type: 'multilineText' });
  assert.deepEqual(records, [
    { url: 'https://example.com/', wordCount: 120, links: 'https://example.com/a\nhttps://example.com/b' },
    { url: 'https://example.com/a', wordCount: 80, links: '' },
  ]);
});

test('number precision covers every value in the column', async (t) => {
  const { fields } = simulateAirtable(t);
  await write([{ price: 5 }, { price: 4.25 }, { price: 3.5 }]);
  assert.deepEqual(fields.price.options, { precision: 2 });
});

test('booleans and lists of objects are written', async (t) => {
  const { fields, records } = simulateAirtable(t);
  await write([{ inStock: true, offers: [{ id: 1 }, { id: 2 }] }]);

  assert.deepEqual(fields.inStock.options, { icon: 'check', color: 'greenBright' });
  assert.equal(fields.offers.type, 'multilineText');
  assert.deepEqual(records, [{ inStock: true, offers: '{"id":1}\n{"id":2}' }]);
});
