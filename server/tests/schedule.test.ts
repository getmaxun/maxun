import assert from 'node:assert/strict';
import { test } from 'node:test';
import cronParser from 'cron-parser';
import { buildCronExpression } from '../src/utils/schedule.ts';

const cases = [
  { runEvery: 1, end: '10:15', expected: ['09:30'] },
  { runEvery: 2, end: '10:15', expected: ['09:30'] },
  { runEvery: 2, end: '13:15', expected: ['09:30', '11:30'] },
  { runEvery: 2, end: '13:30', expected: ['09:30', '11:30', '13:30'] },
  { runEvery: 1, end: '10:45', expected: ['09:30', '10:30'] },
];

for (const { runEvery, end, expected } of cases) {
  test(`every ${runEvery} hour(s) from 09:30 to ${end}`, () => {
    const { cronExpression } = buildCronExpression({
      runEvery,
      runEveryUnit: 'HOURS',
      startFrom: 'MONDAY',
      atTimeStart: '09:30',
      atTimeEnd: end,
      timezone: 'UTC',
    });
    const interval = cronParser.parseExpression(cronExpression, {
      currentDate: '2026-01-05T00:00:00Z',
      endDate: '2026-01-05T23:59:59Z',
      tz: 'UTC',
    });

    assert.deepEqual(
      interval.iterate(24).map((run) => run.toISOString().slice(11, 16)),
      expected,
    );
  });
}

test('accepts runEvery sent as a numeric string', () => {
  const { cronExpression } = buildCronExpression({
    runEvery: '2' as any,
    runEveryUnit: 'HOURS',
    startFrom: 'MONDAY',
    atTimeStart: '09:30',
    atTimeEnd: '13:30',
    timezone: 'UTC',
  });
  assert.equal(cronExpression, '30 9,11,13 * * *');
});

for (const runEvery of ['', 'abc', '1.5', '0x2', '1e1', 0, -1, true, false, [2], {}] as any[]) {
  test(`rejects hourly runEvery ${JSON.stringify(runEvery)}`, () => {
    assert.throws(() => buildCronExpression({
      runEvery,
      runEveryUnit: 'HOURS',
      startFrom: 'MONDAY',
      atTimeStart: '09:30',
      atTimeEnd: '13:30',
      timezone: 'UTC',
    }), /Invalid interval|Missing required/);
  });
}
