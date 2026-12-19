// openai bodies checked against a local fake chat completions server.
import assert from 'assert';
import http from 'http';
import { AddressInfo } from 'net';
import { after, before, describe, it } from 'node:test';
import { createJsonLLM } from '../../src/sdk/aiExtract/llmClient';

let server: http.Server;
let baseUrl: string;
const requests: any[] = [];

function answer(body: any): [number, object] {
  const reasoning = /^(gpt-5|o1|o3|o4)([.-]|$)/.test(body.model);
  if (reasoning && body.max_tokens !== undefined) {
    return [400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model." } }];
  }
  if (reasoning && body.temperature !== undefined && body.temperature !== 1) {
    return [400, { error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } }];
  }
  return [200, { choices: [{ message: { role: 'assistant', content: '{"label":"Products"}' } }] }];
}

async function extract(model?: string) {
  const llm = createJsonLLM({ provider: 'openai', model, apiKey: 'test-key', baseUrl });
  return llm({ label: 'test', system: 'Name lists.', user: 'Name this list.', maxTokens: 64 });
}

describe('openai request parameters', () => {
  before(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        requests.push(body);
        const [status, payload] = answer(body);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('works with the default model when the model is left blank', async () => {
    const result = await extract();
    assert.deepStrictEqual(result.json, { label: 'Products' });
    const body = requests.at(-1);
    assert.strictEqual(body.model, 'gpt-5.6-terra');
    assert.strictEqual(body.max_tokens, undefined);
    assert.strictEqual(body.temperature, undefined);
  });

  it('works with o-series models', async () => {
    await extract('o4-mini');
    assert.strictEqual(requests.at(-1).max_tokens, undefined);
  });

  it('keeps the token cap and temperature for other compatible models', async () => {
    for (const model of ['llama-3.1-8b-instant', 'gpt-50-custom', 'o2-llama-local', 'omni-local']) {
      await extract(model);
      const body = requests.at(-1);
      assert.strictEqual(body.max_tokens, 64);
      assert.strictEqual(body.temperature, 0);
    }
  });
});
