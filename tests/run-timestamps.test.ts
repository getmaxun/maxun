import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { formatRunTimestamp, parseRunTimestamp } from '../src/helpers/runTimestamps';

const originalTimeZone = process.env.TZ;

afterEach(() => {
  if (originalTimeZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimeZone;
});

/** Runs a document robot on a server in the given time zone and returns the stored finish time. */
async function finishTimeStoredBy(timeZone: string): Promise<string> {
  const stubs: Record<string, unknown> = {
    '../../models/Run': {},
    '../../workflow-management/classes/DocumentInterpreter': {
      DocumentInterpreter: { extractData: async () => ({ data: {}, tabName: '', pageCount: 1, model: 'stub' }) },
    },
    '../../storage/mino': { getDocumentFromMinio: async () => Buffer.from('') },
    '../../routes/webhook': { sendWebhook: async () => {} },
    '../../logger': { info() {}, warn() {}, error() {} },
    './documentFile': { PDF_MIME_TYPE: 'application/pdf' },
  };
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) => (request in stubs ? stubs[request] : load(request, ...rest));

  try {
    process.env.TZ = timeZone;
    const { executeDocumentRun } = require('../server/src/utils/document/executeDocumentRun');
    let stored = '';
    const run = { runId: 'run', update: async (values: { finishedAt: string }) => { stored = values.finishedAt; } };
    const io = { of: () => ({ to: () => ({ emit() {} }) }) };
    await executeDocumentRun({ recording_meta: { id: 'robot', name: 'robot' }, recording: {} }, run, 1, io);
    return stored;
  } finally {
    loader._load = load;
  }
}

describe('run timestamps', () => {
  it('a server in UTC and a browser in Kolkata agree on when a run finished', async () => {
    const before = Date.now();
    const stored = await finishTimeStoredBy('UTC');

    process.env.TZ = 'Asia/Kolkata';
    const seen = parseRunTimestamp(stored).getTime();
    assert.ok(Math.abs(seen - before) < 60_000, `${stored} is ${(seen - before) / 3_600_000} h off`);
    assert.equal(formatRunTimestamp(stored), new Date(seen).toLocaleString());
  });

  it("shows the viewer's own time", () => {
    const stored = '2026-12-22T09:30:00.000Z';
    for (const timeZone of ['Asia/Kolkata', 'America/New_York']) {
      process.env.TZ = timeZone;
      assert.equal(formatRunTimestamp(stored), new Date(stored).toLocaleString(undefined, { timeZone }));
    }
  });

  it('leaves timestamps of older runs as they were stored', () => {
    assert.equal(formatRunTimestamp('12/22/2026, 3:04:05 PM'), '12/22/2026, 3:04:05 PM');
    assert.equal(formatRunTimestamp(''), '');
  });

  it('sorts older and newer timestamps together', () => {
    const sorted = [
      '2026-12-22T09:30:00.000Z',
      '9/1/2026, 3:04:05 PM',
      '31/10/2026, 15:04:05',
      '12/1/2026, 3:04:05 PM',
    ].sort((a, b) => parseRunTimestamp(a).getTime() - parseRunTimestamp(b).getTime());
    assert.deepEqual(sorted, [
      '9/1/2026, 3:04:05 PM',
      '31/10/2026, 15:04:05',
      '12/1/2026, 3:04:05 PM',
      '2026-12-22T09:30:00.000Z',
    ]);
  });

  it('reads the formats of other server locales', () => {
    const expected = new Date(2026, 11, 22, 15, 4, 5).getTime();
    for (const value of [
      '12/22/2026, 3:04:05 PM',
      '22/12/2026, 3:04:05 pm',
      '22/12/2026, 15:04:05',
      '12/22/2026, 15:04:05',
      '15:04:05 22/12/2026',
      '2026/12/22, 15:04:05',
      '2026-12-22, 3:04:05 p.m.',
    ]) {
      assert.equal(parseRunTimestamp(value).getTime(), expected, value);
    }
    assert.equal(parseRunTimestamp('12/01/2026, 3:04:05 pm').getTime(), new Date(2026, 0, 12, 15, 4, 5).getTime());
    assert.equal(parseRunTimestamp('12/01/2026, 3:04:05 PM').getTime(), new Date(2026, 11, 1, 15, 4, 5).getTime());
    for (const value of ['not a date', '2026-12-22Tinvalid', '']) {
      assert.equal(parseRunTimestamp(value).getTime(), 0, value);
    }
  });
});
