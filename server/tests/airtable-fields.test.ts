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

const ARRAY_FIELD_TYPES = new Set(['multipleSelects', 'multipleRecordLinks']);
const TEXT_FIELD_TYPES = new Set(['multilineText', 'singleLineText', 'richText']);

// Simulates Airtable: refuses fields without their required options, unknown
// columns, and array/text type mismatches on existing columns.
function simulateAirtable(
  t: TestContext,
  initialFields: Array<{ name: string; type: string; options?: any }> = [],
  initialRecords: Record<string, any>[] = [],
) {
  const fields: Record<string, any> = Object.fromEntries(
    initialFields.map(field => [field.name, field]),
  );
  const records: any[] = [];

  t.mock.method(console, 'log', () => {});
  t.mock.method(Robot, 'findOne', async () => ({ get: () => 'token' }) as any);
  t.mock.method(axios, 'get', async () => ({
    data: { tables: [{ id: 'tbl', name: 'Table', fields: Object.values(fields) }] },
  }) as any);
  t.mock.method(axios, 'post', async (_url: string, field: any) => {
    if (fields[field.name]) {
      throw Object.assign(new Error('Field already exists'), { response: { status: 422 } });
    }
    const missing = (REQUIRED_OPTIONS[field.type] || []).filter(name => field.options?.[name] === undefined);
    if (missing.length > 0) {
      throw Object.assign(new Error('Invalid options'), { response: { status: 422 } });
    }
    fields[field.name] = field;
    return { data: field };
  });

  const existingRows = initialRecords.map((row, idx) => ({ id: `rec${idx}`, fields: row }));
  const table = {
    select: () => ({ all: async () => existingRows, firstPage: async () => existingRows }),
    create: async (batch: any[]) => {
      for (const record of batch) {
        for (const [name, value] of Object.entries(record.fields)) {
          const field = fields[name];
          if (!field) throw new Error(`Unknown field name: "${name}"`);
          if (ARRAY_FIELD_TYPES.has(field.type) && !Array.isArray(value)) {
            throw new Error(`Invalid value for column "${name}": expected array`);
          }
          if (TEXT_FIELD_TYPES.has(field.type) && Array.isArray(value)) {
            throw new Error(`Invalid value for column "${name}": expected text`);
          }
        }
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

test('preserves arrays for existing multipleSelects and multipleRecordLinks columns', async (t) => {
  const { fields, records } = simulateAirtable(t, [
    { name: 'tags', type: 'multipleSelects', options: { choices: [{ name: 'A' }, { name: 'B' }] } },
    { name: 'related', type: 'multipleRecordLinks', options: { linkedTableId: 'tblOther' } },
    { name: 'notes', type: 'multilineText' },
  ]);

  await write([
    {
      tags: ['A', 'B'],
      related: ['rec1', 'rec2'],
      notes: ['line 1', 'line 2'],
      links: ['https://example.com/a', 'https://example.com/b'],
    },
    {
      tags: [],
      related: [],
      notes: [],
      links: [],
    },
  ]);

  assert.equal(fields.links.type, 'multilineText');
  assert.deepEqual(records, [
    {
      tags: ['A', 'B'],
      related: ['rec1', 'rec2'],
      notes: 'line 1\nline 2',
      links: 'https://example.com/a\nhttps://example.com/b',
    },
    {
      tags: [],
      related: [],
      notes: '',
      links: '',
    },
  ]);
});

test('preserves arrays for existing columns when metadata lookup fails', async (t) => {
  const { fields, records } = simulateAirtable(
    t,
    [{ name: 'tags', type: 'multipleSelects', options: { choices: [{ name: 'A' }, { name: 'B' }] } }],
    [{ tags: ['A'] }],
  );
  t.mock.method(console, 'warn', () => {});
  t.mock.method(axios, 'get', async () => {
    throw Object.assign(new Error('Forbidden'), { response: { status: 403 } });
  });

  await write([{ tags: ['A', 'B'], links: ['https://example.com/a'] }]);

  assert.equal(fields.links.type, 'multilineText');
  assert.deepEqual(records, [{ tags: ['A', 'B'], links: 'https://example.com/a' }]);
});
