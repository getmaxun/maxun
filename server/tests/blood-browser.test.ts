import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { resolveBloodBrowserExecutable } from '../src/browser-management/bloodBrowser.ts';

test('resolveBloodBrowserExecutable prefers BLOOD_BROWSER_PATH when executable', () => {
  const result = resolveBloodBrowserExecutable(
    { BLOOD_BROWSER_PATH: '/opt/blood/blood-browser', PATH: '/usr/local/bin' },
    (filePath) => filePath === '/opt/blood/blood-browser' || filePath === '/usr/local/bin/blood-browser',
    'linux',
  );
  assert.equal(result, '/opt/blood/blood-browser');
});

test('resolveBloodBrowserExecutable falls back to PATH on linux and win32', () => {
  const linux = resolveBloodBrowserExecutable(
    { PATH: '/usr/local/bin:/usr/bin' },
    (filePath) => filePath === '/usr/bin/blood-browser',
    'linux',
  );
  assert.equal(linux, '/usr/bin/blood-browser');

  const win = resolveBloodBrowserExecutable(
    { PATH: 'C:\\Tools;C:\\Blood' },
    (filePath) => filePath === 'C:\\Blood\\blood-browser.exe',
    'win32',
  );
  assert.equal(win, 'C:\\Blood\\blood-browser.exe');
});

test('resolveBloodBrowserExecutable returns undefined when no binary is found', () => {
  const result = resolveBloodBrowserExecutable(
    { BLOOD_BROWSER_PATH: '/missing/blood-browser', PATH: '/usr/bin' },
    () => false,
    'linux',
  );
  assert.equal(result, undefined);
});

test('browserConnection and browser server wire Blood Browser fallback', () => {
  const connectionSource = readFileSync(
    new URL('../src/browser-management/browserConnection.ts', import.meta.url),
    'utf8',
  );
  assert.match(connectionSource, /isExecutableFile/);
  assert.match(connectionSource, /resolveBloodBrowserExecutable/);
  assert.match(connectionSource, /BLOOD_BROWSER_PATH/);

  const serverSource = readFileSync(
    new URL('../../browser/server.ts', import.meta.url),
    'utf8',
  );
  assert.match(serverSource, /BLOOD_BROWSER_PATH/);
});
