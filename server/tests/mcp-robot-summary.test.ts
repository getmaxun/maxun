import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

// Calls maxun_get_robot_summary on the real worker, with GET /api/robots/:id
// and GET /api/robots/:id/runs answered by a local server.
async function dataExtracted(runs: any[]) {
  const api = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url?.endsWith('/runs')
      ? { runs: { totalCount: runs.length, items: runs } }
      : { robot: { id: 'robot-1', name: 'Shop', inputParameters: [] } }));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));

  const client = new Client({ name: 'test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['-r', 'ts-node/register/transpile-only', path('../src/mcp-worker.ts')],
      cwd: path('../..'),
      env: {
        TS_NODE_PROJECT: path('../tsconfig.mcp.json'),
        NODE_ENV: 'production',
        MCP_WORKER: 'true',
        MCP_API_KEY: 'test',
        BACKEND_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      },
    }));
    const result: any = await client.callTool({ name: 'maxun_get_robot_summary', arguments: { robot_id: 'robot-1' } });
    return result.content[0].text.match(/^- Total (?:Text|List|Data).*$/gm);
  } finally {
    await client.close();
    api.close();
  }
}

const run = (data: any, status = 'success') => ({ status, data: { textData: {}, listData: {}, ...data }, screenshots: [] });

test('robot summary counts the captured rows of every group', async () => {
  const totals = await dataExtracted([
    run({
      textData: { Texts: [{ title: 'Shop' }] },
      listData: { 'List 1': [{ name: 'a' }, { name: 'b' }], 'List 2': [{ name: 'c' }] },
    }),
    run({ listData: { 'List 1': [{ name: 'a' }, { name: 'b' }] } }),
    run({ listData: { 'List 1': [{ name: 'partial' }] } }, 'failed'),
  ]);
  assert.deepEqual(totals, ['- Total Text Items: 1', '- Total List Items: 5', '- Total Data Points: 6']);
});

test('robot summary reports zero when a run captured no text or lists', async () => {
  const totals = await dataExtracted([run({})]);
  assert.deepEqual(totals, ['- Total Text Items: 0', '- Total List Items: 0', '- Total Data Points: 0']);
});
