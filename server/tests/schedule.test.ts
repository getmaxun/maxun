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
  const { cronExpression, runEvery } = buildCronExpression({
    runEvery: '2',
    runEveryUnit: 'HOURS',
    startFrom: 'MONDAY',
    atTimeStart: '09:30',
    atTimeEnd: '13:30',
    timezone: 'UTC',
  });
  assert.equal(cronExpression, '30 9,11,13 * * *');
  // Routes store this value, so a numeric string must come back as a number.
  assert.equal(runEvery, 2);
});

for (const runEvery of ['', 'abc', '1.5', '0x2', '1e1', 0, -1, true, false, [2], {}]) {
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

for (const runEveryUnit of ['MINUTES', 'DAYS', 'WEEKS', 'MONTHS'] as const) {
  test(`${runEveryUnit}: returns runEvery as a number and rejects non-intervals`, () => {
    const input = {
      runEveryUnit,
      startFrom: 'MONDAY',
      atTimeStart: '09:30',
      atTimeEnd: '13:30',
      timezone: 'UTC',
      dayOfMonth: '5',
    };
    assert.equal(buildCronExpression({ ...input, runEvery: '1' }).runEvery, 1);
    for (const runEvery of ['', '1.5', '1e1', 0, -1, 1.5, true, [1], {}]) {
      assert.throws(() => buildCronExpression({ ...input, runEvery }), /Invalid interval/);
    }
  });
}

test('minute intervals are accepted up to 60 and rejected above it', () => {
  const input = {
    runEveryUnit: 'MINUTES' as const,
    startFrom: 'MONDAY',
    atTimeStart: '09:00',
    atTimeEnd: '17:00',
    timezone: 'UTC',
  };
  assert.equal(buildCronExpression({ ...input, runEvery: 60 }).runEvery, 60);
  for (const runEvery of [61, 90, '120']) {
    assert.throws(() => buildCronExpression({ ...input, runEvery }), /up to 60/);
  }
});

test('hourly intervals are accepted up to 23 and rejected above it', () => {
  const input = {
    runEveryUnit: 'HOURS' as const,
    startFrom: 'MONDAY',
    atTimeStart: '00:00',
    atTimeEnd: '23:59',
    timezone: 'UTC',
  };
  assert.equal(buildCronExpression({ ...input, runEvery: 23 }).cronExpression, '0 0,23 * * *');
  // 24 and above would only ever reach the start hour: once a day.
  for (const runEvery of [24, 30, 48, '24']) {
    assert.throws(() => buildCronExpression({ ...input, runEvery }), /up to 23/);
  }
});

test('minute intervals must divide an hour evenly', () => {
  const input = {
    runEveryUnit: 'MINUTES' as const,
    startFrom: 'MONDAY',
    atTimeStart: '09:00',
    atTimeEnd: '17:00',
    timezone: 'UTC',
  };
  for (const runEvery of [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, '15']) {
    assert.equal(buildCronExpression({ ...input, runEvery }).runEvery, Number(runEvery));
  }
  // */45 runs at :00 and :45 (45 then 15 minutes apart), */7 at :00 :07 ... :56 :00.
  for (const runEvery of [7, 8, 9, 25, 40, 45, 59, '45']) {
    assert.throws(() => buildCronExpression({ ...input, runEvery }), /divide an hour evenly/);
  }
});
