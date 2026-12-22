import { ErrorCode } from '../common/errors/error-codes';

const MS_PER_DAY = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const STREAK_CALENDAR_DAYS = 28;

export type StreakCalendarStatus =
  'active' | 'missed' | 'freeze' | 'rest' | 'today_pending' | 'future';

export type DateNotFreezableReason =
  'outside_window' | 'already_protected' | 'not_missed' | 'too_old';

export interface StreakCalendarDay {
  date: string;
  status: StreakCalendarStatus;
  can_freeze: boolean;
}

export interface StreakWeekSummary {
  active_days: number;
  total_days: 7;
  start_date: string;
}

export interface StreakEvaluationResult {
  current_streak_days: number;
  longest_streak_days: number;
  last_active_date: string | null;
  today: string;
  timezone: string;
  calendar_leading_offset_days: number;
  week: StreakWeekSummary;
  calendar: StreakCalendarDay[];
  freezable_dates: string[];
}

export const STREAK_LEGEND: Array<{ status: StreakCalendarStatus; label: string }> = [
  { status: 'active', label: 'Active' },
  { status: 'missed', label: 'Missed' },
  { status: 'freeze', label: 'Freeze used' },
  { status: 'rest', label: 'Rest day' },
  { status: 'today_pending', label: 'Today' },
  { status: 'future', label: 'Upcoming' },
];

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.trim().length === 0) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimeZone(timeZone?: string | null): string {
  if (!timeZone || typeof timeZone !== 'string') {
    return 'UTC';
  }
  const trimmed = timeZone.trim();
  return isValidTimeZone(trimmed) ? trimmed : 'UTC';
}

export function toZonedDateString(input: Date | string, timeZone = 'UTC'): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid date value: ${String(input)}`);
  }
  const tz = timeZone && timeZone.trim() ? timeZone.trim() : 'UTC';
  if (tz === 'UTC') {
    return d.toISOString().slice(0, 10);
  }
  // en-CA formats deterministically as YYYY-MM-DD in all Node ICU builds
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
  if (!DATE_RE.test(formatted)) {
    throw new Error(`Failed to format zoned date for timezone ${tz}: ${formatted}`);
  }
  return formatted;
}

export function toUtcDateString(input: Date | string): string {
  return toZonedDateString(input, 'UTC');
}

export function isValidUtcDateString(dateStr: string): boolean {
  if (!DATE_RE.test(dateStr)) {
    return false;
  }
  const parsed = new Date(`${dateStr}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateStr;
}

export function addCalendarDays(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

/**
 * 0 = Monday, ..., 6 = Sunday (ISO Monday-first grid offset).
 */
export function getWeekdayMondayZero(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sun, 1 = Mon, ...
  return (utcDay + 6) % 7;
}

export function getMondayWeekStart(dateStr: string): string {
  return addCalendarDays(dateStr, -getWeekdayMondayZero(dateStr));
}

export function diffUtcDays(fromDate: string, toDate: string): number {
  const fromMs = Date.parse(`${fromDate}T00:00:00.000Z`);
  const toMs = Date.parse(`${toDate}T00:00:00.000Z`);
  return Math.round((toMs - fromMs) / MS_PER_DAY);
}

export function enumerateUtcDatesBetween(fromExclusive: string, toExclusive: string): string[] {
  const gap = diffUtcDays(fromExclusive, toExclusive);
  if (gap <= 1) {
    return [];
  }
  const startMs = Date.parse(`${fromExclusive}T00:00:00.000Z`);
  const out: string[] = [];
  for (let i = 1; i < gap; i++) {
    out.push(new Date(startMs + i * MS_PER_DAY).toISOString().slice(0, 10));
  }
  return out;
}

function isGapProtected(
  fromExclusive: string,
  toExclusive: string,
  protectedDays: Set<string>,
): boolean {
  const missed = enumerateUtcDatesBetween(fromExclusive, toExclusive);
  return missed.every((d) => protectedDays.has(d));
}

export function recomputeStreak(input: {
  activeDays: Iterable<string>;
  freezeDays: Set<string>;
  previousLongestDays?: number;
  today?: string;
  restDays?: Set<string>;
}): {
  currentDays: number;
  longestDays: number;
  lastActiveDate: string | null;
} {
  const sortedAll = [...new Set(input.activeDays)].sort();
  const sorted = input.today ? sortedAll.filter((d) => d <= input.today!) : sortedAll;
  if (sorted.length === 0) {
    return {
      currentDays: 0,
      longestDays: input.previousLongestDays ?? 0,
      lastActiveDate: null,
    };
  }

  const protectedDays = new Set<string>(input.freezeDays);
  if (input.restDays) {
    for (const r of input.restDays) {
      protectedDays.add(r);
    }
  }

  let run = 1;
  let longest = Math.max(1, input.previousLongestDays ?? 0);
  let prev = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i];
    const gap = diffUtcDays(prev, curr);
    if (gap === 1) {
      run += 1;
    } else if (gap > 1) {
      run = isGapProtected(prev, curr, protectedDays) ? run + 1 : 1;
    }
    if (run > longest) {
      longest = run;
    }
    prev = curr;
  }

  // If today is supplied, check whether any closed day strictly between lastActiveDate and today was missed without protection.
  let currentDays = run;
  if (input.today) {
    const tailGapDays = enumerateUtcDatesBetween(prev, input.today);
    const tailAlive = tailGapDays.every((d) => protectedDays.has(d));
    if (!tailAlive) {
      currentDays = 0;
    }
  }

  return {
    currentDays,
    longestDays: longest,
    lastActiveDate: prev,
  };
}

export function computeFreezableDates(input: {
  activeDays: Set<string>;
  freezeDays: Set<string>;
  restDays?: Set<string>;
  today: string;
  protectWindowDays: number;
}): string[] {
  const sortedActive = [...input.activeDays].filter((d) => d <= input.today).sort();
  if (sortedActive.length === 0 || input.protectWindowDays < 1) {
    return [];
  }

  const restDays = input.restDays ?? new Set<string>();
  const protectedDays = new Set<string>(input.freezeDays);
  for (const r of restDays) {
    protectedDays.add(r);
  }

  const earliestActive = sortedActive[0];
  const yesterday = addCalendarDays(input.today, -1);

  // Walk backwards from yesterday to find the latest missed day outside protectWindowDays
  // that permanently severs any earlier active history from reaching today.
  let latestUnrecoverableBreak: string | null = null;
  let cursor = yesterday;
  while (cursor >= earliestActive) {
    const isCovered = input.activeDays.has(cursor) || protectedDays.has(cursor);
    if (!isCovered && diffUtcDays(cursor, input.today) > input.protectWindowDays) {
      latestUnrecoverableBreak = cursor;
      break;
    }
    cursor = addCalendarDays(cursor, -1);
  }

  const reachableActive = latestUnrecoverableBreak
    ? sortedActive.filter((d) => d > latestUnrecoverableBreak!)
    : sortedActive;

  if (reachableActive.length === 0) {
    return [];
  }

  const earliestReachableActive = reachableActive[0];
  const windowStart = addCalendarDays(input.today, -input.protectWindowDays);
  const startScan = windowStart > earliestReachableActive ? windowStart : earliestReachableActive;

  const result: string[] = [];
  let scan = startScan;
  while (scan <= yesterday) {
    const isActive = input.activeDays.has(scan);
    const isProtected = protectedDays.has(scan);
    if (!isActive && !isProtected && scan > earliestReachableActive) {
      result.push(scan);
    }
    scan = addCalendarDays(scan, 1);
  }

  return result;
}

/**
 * Single shared domain evaluation used by GET /v1/streak, profile summaries,
 * level headers, and daily closeout so current/longest streaks never disagree.
 */
export function evaluateStreakState(input: {
  activeDays: Iterable<string>;
  freezeDays: Iterable<string>;
  restDays?: Iterable<string>;
  today: string;
  timezone: string;
  protectWindowDays: number;
  previousLongestDays?: number;
  calendarDays?: number;
}): StreakEvaluationResult {
  const activeSet = new Set<string>(input.activeDays);
  const freezeSet = new Set<string>(input.freezeDays);
  const restSet = new Set<string>(input.restDays ?? []);

  const recomputed = recomputeStreak({
    activeDays: activeSet,
    freezeDays: freezeSet,
    restDays: restSet,
    previousLongestDays: input.previousLongestDays ?? 0,
    today: input.today,
  });

  const freezableDates = computeFreezableDates({
    activeDays: activeSet,
    freezeDays: freezeSet,
    restDays: restSet,
    today: input.today,
    protectWindowDays: input.protectWindowDays,
  });
  const freezableSet = new Set(freezableDates);

  const daysCount = input.calendarDays ?? STREAK_CALENDAR_DAYS;
  const startCal = addCalendarDays(input.today, -(daysCount - 1));
  const calendar: StreakCalendarDay[] = [];
  for (let i = 0; i < daysCount; i++) {
    const date = addCalendarDays(startCal, i);
    let status: StreakCalendarStatus;
    if (date > input.today) {
      status = 'future';
    } else if (activeSet.has(date)) {
      status = 'active';
    } else if (freezeSet.has(date)) {
      status = 'freeze';
    } else if (restSet.has(date)) {
      status = 'rest';
    } else if (date === input.today) {
      status = 'today_pending';
    } else {
      status = 'missed';
    }
    calendar.push({
      date,
      status,
      can_freeze: status === 'missed' && freezableSet.has(date),
    });
  }

  const weekStart = getMondayWeekStart(input.today);
  let weekActiveDays = 0;
  for (let i = 0; i < 7; i++) {
    const d = addCalendarDays(weekStart, i);
    if (d <= input.today && activeSet.has(d)) {
      weekActiveDays += 1;
    }
  }

  return {
    current_streak_days: recomputed.currentDays,
    longest_streak_days: recomputed.longestDays,
    last_active_date: recomputed.lastActiveDate,
    today: input.today,
    timezone: input.timezone,
    calendar_leading_offset_days: getWeekdayMondayZero(startCal),
    week: {
      active_days: weekActiveDays,
      total_days: 7,
      start_date: weekStart,
    },
    calendar,
    freezable_dates: freezableDates,
  };
}

export function validateFreezeCandidate(input: {
  date: string;
  today: string;
  protectWindowDays: number;
  freezesAvailable: number;
  activeDays: Set<string>;
  freezeDays: Set<string>;
  restDays?: Set<string>;
}):
  | { valid: true }
  | {
      valid: false;
      errorCode:
        ErrorCode.VALIDATION_FAILED | ErrorCode.NO_FREEZES_AVAILABLE | ErrorCode.DATE_NOT_FREEZABLE;
      reason?: DateNotFreezableReason;
      message: string;
    } {
  if (!isValidUtcDateString(input.date)) {
    return {
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
      message: 'date must be a valid YYYY-MM-DD date.',
    };
  }

  if (input.activeDays.has(input.date) || input.restDays?.has(input.date)) {
    return {
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'not_missed',
      message:
        'Cannot apply streak freeze to a day that already has a verified activity or rest day.',
    };
  }

  if (input.freezeDays.has(input.date)) {
    return {
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'already_protected',
      message: 'Streak freeze is already applied for this date.',
    };
  }

  const ageDays = diffUtcDays(input.date, input.today);
  if (ageDays === 0) {
    return {
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'not_missed',
      message: 'Today has not ended yet and does not need a freeze.',
    };
  }

  if (ageDays < 1 || ageDays > input.protectWindowDays) {
    return {
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'outside_window',
      message: `Freeze date must be within the last ${input.protectWindowDays} days.`,
    };
  }

  const freezable = computeFreezableDates({
    activeDays: input.activeDays,
    freezeDays: input.freezeDays,
    restDays: input.restDays,
    today: input.today,
    protectWindowDays: input.protectWindowDays,
  });
  if (!freezable.includes(input.date)) {
    return {
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'too_old',
      message:
        'This date cannot restore an active streak because an earlier missed day is outside the protection window.',
    };
  }

  if (input.freezesAvailable <= 0) {
    return {
      valid: false,
      errorCode: ErrorCode.NO_FREEZES_AVAILABLE,
      message: 'No streak freezes available.',
    };
  }

  return { valid: true };
}

/**
 * Legacy helper retained for backward compatibility.
 */
export function validateStreakFreeze(input: {
  date: string;
  todayUtc: string;
  windowDays: number;
  freezesAvailable: number;
  activeDays: Set<string>;
  freezeDays: Set<string>;
}): { valid: true } | { valid: false; errorCode: ErrorCode; message: string } {
  if (!isValidUtcDateString(input.date)) {
    return {
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
      message: 'date must be a valid YYYY-MM-DD UTC date.',
    };
  }

  if (input.freezesAvailable <= 0) {
    return {
      valid: false,
      errorCode: ErrorCode.NO_FREEZES_AVAILABLE,
      message: 'No streak freezes available.',
    };
  }

  const ageDays = diffUtcDays(input.date, input.todayUtc);
  if (ageDays < 1 || ageDays > input.windowDays) {
    return {
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
      message: `Freeze date must be a missed day within the last ${input.windowDays} days.`,
    };
  }

  if (input.activeDays.has(input.date)) {
    return {
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
      message: 'Cannot apply streak freeze to a day that already has a verified activity.',
    };
  }

  if (input.freezeDays.has(input.date)) {
    return {
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
      message: 'Streak freeze is already applied for this date.',
    };
  }

  return { valid: true };
}
