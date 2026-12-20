import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { guardLlmBaseUrl } from '../src/utils/llm-endpoint.ts';

describe('guardLlmBaseUrl', () => {
  it('strips trailing slashes from custom base URLs', () => {
    assert.equal(
      guardLlmBaseUrl('https://api.openai.com/v1/'),
      'https://api.openai.com/v1'
    );
    assert.equal(
      guardLlmBaseUrl('https://proxy.example.com/openai/v1///'),
      'https://proxy.example.com/openai/v1'
    );
    assert.equal(
      guardLlmBaseUrl('http://localhost:11434/'),
      'http://localhost:11434'
    );
  });

  it('trims surrounding whitespace before validating and returning', () => {
    assert.equal(
      guardLlmBaseUrl('  https://proxy.example.com/v1/  '),
      'https://proxy.example.com/v1'
    );
    assert.equal(
      guardLlmBaseUrl('\thttp://localhost:11434\n'),
      'http://localhost:11434'
    );
  });

  it('leaves normalized URLs unchanged', () => {
    assert.equal(
      guardLlmBaseUrl('https://api.openai.com/v1'),
      'https://api.openai.com/v1'
    );
  });

  it('still blocks link-local IPv4 and IPv6 addresses', () => {
    assert.throws(
      () => guardLlmBaseUrl('  http://169.254.169.254/latest/meta-data/  '),
      /link-local/
    );
    assert.throws(
      () => guardLlmBaseUrl('http://[fe80::1]:8080/'),
      /link-local/
    );
  });
});
