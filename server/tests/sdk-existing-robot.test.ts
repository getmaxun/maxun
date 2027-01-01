import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';

// Set before the server modules load. Nothing connects: the models and the
// workflow generator are replaced below.
Object.assign(process.env, {
  DB_USER: 'test',
  DB_PASSWORD: 'test',
  DB_HOST: '127.0.0.1',
  DB_PORT: '1',
  DB_NAME: 'test',
  ENCRYPTION_KEY: '0'.repeat(64),
  MAXUN_TELEMETRY: 'false',
});

const Robot = require('../src/models/Robot').default;
const User = require('../src/models/User').default;
const { WorkflowEnricher } = require('../src/sdk/workflowEnricher');
const sdkRouter = require('../src/api/sdk').default;

const PAGE = 'https://93.184.215.14/products';
const llm = { llmProvider: 'ollama', llmModel: 'test' };

let saved: any;
let generations = 0;
let createError: any;
let base = '';
const server = express().use(express.json()).use('/api', sdkRouter).listen(0, '127.0.0.1');

before(async () => {
  User.findOne = async () => ({ id: 1 });
  Robot.findOne = async () => saved ?? null;
  Robot.create = async (values: any) => {
    if (createError) throw createError;
    return (saved = values);
  };
  WorkflowEnricher.generateWorkflowFromPrompt = async () => {
    generations++;
    return { success: true, workflow: [{ where: { url: PAGE }, what: [] }] };
  };
  if (!server.listening) await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sdk`;
});

after(() => server.close());

beforeEach(() => {
  saved = undefined;
  generations = 0;
  createError = undefined;
});

async function post(path: string, body: any) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const extract = (prompt: string, rest: any = {}) =>
  post('/extract/llm', { url: PAGE, prompt, robotName: 'Products', ...llm, ...rest });

const scrape = (meta: any = {}) =>
  post('/robots', { meta: { name: 'Products', type: 'scrape', url: PAGE, ...llm, ...meta }, workflow: [] });

test('prompt extract: the same settings return the existing robot without generating again', async () => {
  const first = await extract('Get the product names');
  assert.equal(first.status, 200);

  const again = await extract(' Get the product names ');
  assert.equal(again.status, 200);
  assert.equal(again.body.existing, true);
  assert.equal(again.body.data.robotId, first.body.data.robotId);
  assert.equal(again.body.data.description, 'Get the product names');
  assert.equal(generations, 1);
});

test('prompt extract: other settings are a conflict', async () => {
  await extract('Get the product names');
  assert.equal((await extract('Get the product prices')).status, 409);
  assert.equal((await extract('Get the product names', { url: `${PAGE}/new` })).status, 409);
  assert.equal((await extract('Get the product names', { compareRuns: true })).status, 409);
  assert.equal(generations, 1);
});

test('prompt extract: a robot without a stored prompt, or still being created, is a conflict', async () => {
  await extract('Get the product names');
  const meta = saved.recording_meta;

  saved.recording_meta = { ...meta, status: 'creating' };
  assert.equal((await extract('Get the product names')).status, 409);

  const { prompt: _prompt, ...withoutPrompt } = meta;
  saved.recording_meta = withoutPrompt;
  assert.equal((await extract('Get the product names')).status, 409);
});

test('prompt extract: a name taken while the workflow was generated is a conflict', async () => {
  createError = Object.assign(new Error('duplicate key'), { name: 'SequelizeUniqueConstraintError' });
  assert.equal((await extract('Get the product names')).status, 409);
});

test('scrape: the same Smart Query returns the existing robot, another one is a conflict', async () => {
  assert.equal((await scrape({ promptInstructions: 'What is the price?' })).status, 201);

  const again = await scrape({ promptInstructions: 'What is the price?' });
  assert.equal(again.status, 200);
  assert.equal(again.body.existing, true);

  assert.equal((await scrape({ promptInstructions: 'Who is the seller?' })).status, 409);
  assert.equal((await scrape()).status, 409);
});

test('scrape: no Smart Query still matches a robot without one', async () => {
  assert.equal((await scrape()).status, 201);
  assert.equal((await scrape()).status, 200);
  assert.equal((await scrape({ promptInstructions: '' })).status, 200);
  assert.equal((await scrape({ promptInstructions: 'What is the price?' })).status, 409);
});
