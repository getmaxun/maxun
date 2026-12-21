import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { listSpreadsheets } from '../src/utils/gsheetFiles.ts';

// Simulated Drive: 100 results per page unless pageSize is given, shared drive
// items only when they are explicitly requested.
function fakeDrive(mine: number, shared: number) {
  const make = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, name: `${prefix} ${i}` }));
  return {
    files: {
      list: async (params: any) => {
        const all = make('mine', mine);
        if (params.includeItemsFromAllDrives && params.supportsAllDrives && params.corpora === 'allDrives') {
          all.push(...make('shared', shared));
        }
        const start = Number(params.pageToken ?? 0);
        const end = start + (params.pageSize ?? 100);
        return {
          data: {
            files: all.slice(start, end),
            nextPageToken: end < all.length ? String(end) : undefined,
          },
        };
      },
    },
  };
}

test('returns spreadsheets from every page', async () => {
  const files = await listSpreadsheets(fakeDrive(2500, 0));
  assert.equal(files.length, 2500);
});

test('includes spreadsheets from shared drives', async () => {
  const files = await listSpreadsheets(fakeDrive(0, 3));
  assert.deepEqual(files.map((f) => f.id), ['shared0', 'shared1', 'shared2']);
});

test('the auth routes list spreadsheets through the helper', () => {
  const source = readFileSync(new URL('../src/routes/auth.ts', import.meta.url), 'utf8');
  assert.equal(source.match(/await listSpreadsheets\(drive\)/g)?.length, 2);
  assert.doesNotMatch(source, /drive\.files\.list/);
});
