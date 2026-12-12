import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardLlmBaseUrl } from '../src/utils/llm-endpoint';

for (const url of [
  'http://169.254.169.254/v1',
  'http://[fe80::1]/v1',
  'http://[::ffff:169.254.169.254]/v1',
  'http://[::ffff:a9fe:a9fe]/v1',
]) {
  test(`refuses link-local base URL ${url}`, () => {
    assert.throws(() => guardLlmBaseUrl(url), /link-local/);
  });
}

for (const url of [
  'https://api.openai.com/v1',
  'http://127.0.0.1:11434/v1',
  'http://[::ffff:7f00:1]:11434/v1',
  'http://[::ffff:8.8.8.8]/v1',
]) {
  test(`allows base URL ${url}`, () => {
    assert.equal(guardLlmBaseUrl(url), url);
  });
}
