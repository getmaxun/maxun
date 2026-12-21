import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSchedule, computeNextRun, isScheduledTime, ScheduleInput, ScheduleValidationError } from '../src/utils/schedule';

const input: ScheduleInput = {
  runEveryUnit: 'MINUTES', runEvery: '5', startFrom: 'SUNDAY',
  atTimeStart: '09:30', atTimeEnd: '10:15', timezone: 'UTC',
};

const utc = (time: string) => new Date(`2026-01-04T${time}:00Z`);

test('includes both window boundaries and rolls over after the last tick', () => {
  const schedule = buildSchedule(input, utc('08:59'));
  assert.equal(schedule.runEvery, 5);
  assert.deepEqual(schedule.nextRunAt, utc('09:30'));
  assert.deepEqual(computeNextRun(schedule, utc('10:10')), utc('10:15'));
  assert.deepEqual(computeNextRun(schedule, utc('10:15')), new Date('2026-01-05T09:30Z'));
});

test('runs exactly ten times from 09:30 through 10:15', () => {
  const schedule = buildSchedule(input, utc('00:00'));
  let next = schedule.nextRunAt;
  for (let i = 0; i < 10; i++) {
    assert.equal(next.getTime(), utc('09:30').getTime() + i * 5 * 60_000);
    next = computeNextRun(schedule, next);
  }
  assert.deepEqual(next, new Date('2026-01-05T09:30Z'));
});

test('keeps the start minute offset across hours and skips an unaligned end', () => {
  const schedule = buildSchedule({ ...input, runEvery: 15, atTimeStart: '09:07' }, utc('09:52'));
  assert.deepEqual(schedule.nextRunAt, utc('10:07'));
  assert.deepEqual(computeNextRun(schedule, utc('10:07')), new Date('2026-01-05T09:07Z'));
});

test('a same-hour window shorter than a 60-minute interval runs once a day', () => {
  const schedule = buildSchedule({ ...input, runEvery: 60, atTimeEnd: '09:45' }, utc('09:00'));
  assert.deepEqual(schedule.nextRunAt, utc('09:30'));
  assert.deepEqual(computeNextRun(schedule, utc('09:30')), new Date('2026-01-05T09:30Z'));
});

test('uses local window boundaries in a half-hour timezone', () => {
  const schedule = buildSchedule({ ...input, timezone: 'Asia/Kolkata' }, utc('03:15'));
  assert.deepEqual(schedule.nextRunAt, utc('04:00'));
  assert.deepEqual(computeNextRun(schedule, utc('04:45')), new Date('2026-01-05T04:00Z'));
});

test('skips a window entirely inside the spring daylight saving gap', () => {
  const schedule = buildSchedule({
    ...input, timezone: 'America/New_York', atTimeStart: '02:10', atTimeEnd: '02:30',
  }, new Date('2026-03-08T06:59Z'));
  assert.deepEqual(schedule.nextRunAt, new Date('2026-03-09T06:10Z'));
});

test('checks legacy cron ticks against the saved window and interval', () => {
  const legacy = { ...input, runEvery: 15, atTimeStart: '09:07', cronExpression: '*/15 9-10 * * *' };
  assert.equal(isScheduledTime(legacy, utc('09:00')), false);
  assert.equal(isScheduledTime(legacy, utc('09:15')), false);
  assert.equal(isScheduledTime(legacy, utc('10:07')), true);
  assert.equal(isScheduledTime(legacy, utc('10:22')), false);
  assert.deepEqual(computeNextRun(legacy, utc('09:00')), utc('09:07'));
});

test('hourly schedules still exclude ticks past the end minute', () => {
  const schedule = buildSchedule({ ...input, runEveryUnit: 'HOURS', runEvery: 1 }, utc('09:30'));
  assert.deepEqual(schedule.nextRunAt, new Date('2026-01-05T09:30Z'));
});

test('rejects invalid intervals, reversed windows and non-string times', () => {
  for (const invalid of [{ runEvery: 7 }, { atTimeEnd: '09:00' }, { atTimeStart: ['09:30'] }, { atTimeEnd: ['10:15'] }]) {
    assert.throws(() => buildSchedule({ ...input, ...invalid } as ScheduleInput, utc('08:00')), ScheduleValidationError);
  }
});

test('runs a late tick only until the next tick is due', () => {
  const schedule = buildSchedule(input, utc('09:00'));
  assert.equal(isScheduledTime(schedule, utc('09:30'), utc('09:31')), true);
  assert.equal(isScheduledTime(schedule, utc('09:30'), utc('10:05')), false);
  assert.deepEqual(computeNextRun(schedule, utc('10:05')), utc('10:10'));
  assert.equal(isScheduledTime(schedule, utc('10:15'), new Date('2026-01-04T10:19:59Z')), true);
  assert.equal(isScheduledTime(schedule, utc('10:15'), utc('10:20')), false);
  assert.deepEqual(computeNextRun(schedule, utc('10:20')), new Date('2026-01-05T09:30Z'));
});

test('accepts times with seconds', () => {
  const schedule = buildSchedule({ ...input, atTimeStart: '09:30:00', atTimeEnd: '10:15:00' }, utc('09:00'));
  assert.deepEqual(schedule.nextRunAt, utc('09:30'));
  assert.equal(isScheduledTime(schedule, utc('10:15')), true);
});
