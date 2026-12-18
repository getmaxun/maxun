import cronParser from 'cron-parser';
import moment from 'moment-timezone';
import cron from 'node-cron';

/**
 * Thrown by buildCronExpression when the schedule input is invalid.
 * `field` names the offending input so callers can surface it in a 400 response.
 */
export class ScheduleValidationError extends Error {
  public field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = 'ScheduleValidationError';
    this.field = field;
  }
}

export type RunEveryUnit = 'MINUTES' | 'HOURS' | 'DAYS' | 'WEEKS' | 'MONTHS';

export interface ScheduleInput {
  /** Comes straight from the request body: a number, or a numeric string from API clients. */
  runEvery: unknown;
  runEveryUnit: RunEveryUnit;
  startFrom: string;
  atTimeStart: string;
  atTimeEnd: string;
  timezone: string;
  dayOfMonth?: string;
}

/**
 * A positive whole number, given as a number or as a string of digits ("2").
 * Anything else (booleans, arrays, "1.5", "0x2", "1e1") is not an interval;
 * Number() alone would turn true into 1 and [2] into 2.
 */
function parseRunEvery(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value)
    : NaN;
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]?\d|2[0-3]):[0-5]?\d(?::[0-5]\d)?$/.test(value);
}

const DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'] as const;

/**
 * Validates schedule inputs and builds a cron expression from the structured
 * UI/API fields. Owns EVERY schedule validation (timezone, time format, day,
 * unit, generated-cron sanity) so both the dashboard route and the API route
 * share one implementation. Throws ScheduleValidationError on any bad input.
 */
export function buildCronExpression(input: ScheduleInput) {
  const { runEvery: rawRunEvery, runEveryUnit, startFrom, atTimeStart, atTimeEnd, timezone, dayOfMonth } = input;

  // Required parameters
  if (rawRunEvery === undefined || rawRunEvery === null || !runEveryUnit || !startFrom || !atTimeStart || !atTimeEnd || !timezone) {
    throw new ScheduleValidationError('body', 'Missing required parameters');
  }

  // Interval: callers store this normalized number, not the raw request value.
  const runEvery = parseRunEvery(rawRunEvery);
  if (runEvery === null) {
    throw new ScheduleValidationError('runEvery', 'Invalid interval');
  }

  // Timezone
  if (typeof timezone !== 'string' || !moment.tz.zone(timezone)) {
    throw new ScheduleValidationError('timezone', 'Invalid timezone');
  }

  if (!isTime(atTimeStart)) throw new ScheduleValidationError('atTimeStart', 'Invalid time format');
  if (!isTime(atTimeEnd)) throw new ScheduleValidationError('atTimeEnd', 'Invalid time format');
  const [startHours, startMinutes] = atTimeStart.split(':').map(Number);
  const [endHours, endMinutes] = atTimeEnd.split(':').map(Number);

  // Start day
  const dayIndex = DAYS.findIndex(day => day === startFrom);
  if (dayIndex === -1) {
    throw new ScheduleValidationError('startFrom', 'Invalid start day');
  }

  // For sub-daily units, atTimeStart/atTimeEnd bound an "in between" window
  // (see the dashboard schedule UI), so the end must be strictly after the start.
  if (runEveryUnit === 'MINUTES' || runEveryUnit === 'HOURS') {
    if (endHours * 60 + endMinutes <= startHours * 60 + startMinutes) {
      throw new ScheduleValidationError('atTimeEnd', 'End time must be after start time');
    }
    // An hourly interval needs the window to cross an hour boundary; a same-hour
    // window can't produce a valid hour range for the cron step.
    if (runEveryUnit === 'HOURS' && startHours === endHours) {
      throw new ScheduleValidationError('atTimeEnd', 'Hourly schedules need a window spanning at least one hour');
    }
  }

  // cron has no field for multi-week intervals; a day-of-week field can only
  // say "every week on day X", so reject anything the schedule can't honor.
  if (runEveryUnit === 'WEEKS' && runEvery > 1) {
    throw new ScheduleValidationError('runEvery', 'Weekly schedules only support an interval of 1');
  }

  // Hourly runs repeat inside one day's window, so a step of 24 hours or more
  // only ever reaches the start hour: it runs once a day. Use DAYS for that.
  if (runEveryUnit === 'HOURS' && runEvery > 23) {
    throw new ScheduleValidationError('runEvery', 'Hourly schedules only support an interval of up to 23; use days for longer intervals');
  }

  // The minute field restarts every hour, so only steps that divide 60 run
  // evenly: */45 fires at :00 and :45 (45 then 15 minutes apart), and a step
  // above 60 just runs hourly.
  if (runEveryUnit === 'MINUTES' && 60 % runEvery !== 0) {
    throw new ScheduleValidationError(
      'runEvery',
      'Minute schedules only support intervals of up to 60 that divide an hour evenly: 1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30 or 60'
    );
  }

  const dom = Number(dayOfMonth);
  if (runEveryUnit === 'MONTHS' && (!dayOfMonth || !Number.isInteger(dom) || dom < 1 || dom > 31)) {
    throw new ScheduleValidationError('dayOfMonth', 'Invalid day of month');
  }

  // Build cron expression based on run frequency and starting day
  let cronExpression: string | undefined;

  switch (runEveryUnit) {
    case 'MINUTES':
      cronExpression = minuteCron(startHours, startMinutes, endHours, runEvery);
      break;
    case 'HOURS': {
      const lastHour = startMinutes > endMinutes ? endHours - 1 : endHours;
      const hours: number[] = [];
      for (let hour = startHours; hour <= lastHour; hour += runEvery) {
        hours.push(hour);
      }
      cronExpression = `${startMinutes} ${hours.join(',')} * * *`;
      break;
    }
    case 'DAYS':
      cronExpression = `${startMinutes} ${startHours} */${runEvery} * *`;
      break;
    case 'WEEKS':
      cronExpression = `${startMinutes} ${startHours} * * ${dayIndex}`;
      break;
    case 'MONTHS':
      // todo: handle leap year
      cronExpression = `${startMinutes} ${startHours} ${dom} */${runEvery} *`;
      break;
    default:
      throw new ScheduleValidationError('runEveryUnit', 'Invalid runEveryUnit');
  }

  // Validate generated cron expression
  if (!cronExpression || !cron.validate(cronExpression)) {
    throw new ScheduleValidationError('runEvery', 'Invalid cron expression generated');
  }

  return { cronExpression, runEvery, startFrom: DAYS[dayIndex] };
}

// cron repeats the same minutes every hour, so we check the window separately.
function minuteCron(startHour: number, startMinute: number, endHour: number, step: number) {
  const offset = startMinute % step;
  let minutes = `*/${step}`;
  if (step === 60) minutes = String(offset);
  else if (offset) minutes = `${offset}-59/${step}`;
  const hours = startHour === endHour ? String(startHour) : `${startHour}-${endHour}`;
  return `${minutes} ${hours} * * *`;
}

export type StoredSchedule = {
  cronExpression?: string;
  timezone: string;
  runEveryUnit: RunEveryUnit;
  runEvery: number;
  atTimeStart?: string;
  atTimeEnd?: string;
};

function minuteWindow(schedule: StoredSchedule) {
  const { runEveryUnit, atTimeStart, atTimeEnd, timezone } = schedule;
  if (runEveryUnit !== 'MINUTES' || !isTime(atTimeStart) || !isTime(atTimeEnd)) return;
  const runEvery = parseRunEvery(schedule.runEvery);
  if (!runEvery || 60 % runEvery !== 0 || typeof timezone !== 'string' || !moment.tz.zone(timezone)) return;
  const [startHour, startMinute] = atTimeStart.split(':').map(Number);
  const [endHour, endMinute] = atTimeEnd.split(':').map(Number);
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  if (start >= end) return;

  return {
    runEvery,
    cronExpression: minuteCron(startHour, startMinute, endHour, runEvery),
    contains(date: Date, requireTick = true) {
      const local = moment.tz(date, timezone);
      const minute = local.hour() * 60 + local.minute();
      return minute >= start && minute <= end && (!requireTick || (minute - start) % runEvery === 0);
    },
  };
}

export function computeNextRun(schedule: StoredSchedule, currentDate = new Date()) {
  const window = minuteWindow(schedule);
  const expression = window?.cronExpression ?? schedule.cronExpression;
  if (!expression) throw new Error('Missing schedule cron expression');
  const interval = cronParser.parseExpression(expression, {
    tz: schedule.timezone, currentDate,
  });
  const maxCandidates = 24 * 60;
  for (let i = 0; i < maxCandidates; i++) {
    const candidate = interval.next().toDate();
    if (!window || window.contains(candidate)) return candidate;
  }
  throw new Error('No valid run in the schedule window');
}

export function isScheduledTime(schedule: StoredSchedule, due: Date, now = due) {
  const window = minuteWindow(schedule);
  if (!window) return true;
  // a late poll can still run a due tick until the next tick would be due.
  const beforeNextTick = now.getTime() - due.getTime() < window.runEvery * 60_000;
  return window.contains(due) && (window.contains(now, false) || beforeNextTick);
}

export function buildSchedule(input: ScheduleInput, now = new Date()) {
  const schedule = { ...input, ...buildCronExpression(input) };
  return { ...schedule, nextRunAt: computeNextRun(schedule, now) };
}
