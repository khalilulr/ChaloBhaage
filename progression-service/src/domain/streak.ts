import { ErrorCode } from '../common/errors/error-codes';

const MS_PER_DAY = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function toUtcDateString(input: Date | string): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid date value: ${String(input)}`);
  }
  return d.toISOString().slice(0, 10);
}

export function isValidUtcDateString(dateStr: string): boolean {
  if (!DATE_RE.test(dateStr)) {
    return false;
  }
  const parsed = new Date(`${dateStr}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateStr;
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

export function recomputeStreak(input: {
  activeDays: Iterable<string>;
  freezeDays: Set<string>;
  previousLongestDays?: number;
}): {
  currentDays: number;
  longestDays: number;
  lastActiveDate: string | null;
} {
  const sorted = [...new Set(input.activeDays)].sort();
  if (sorted.length === 0) {
    return {
      currentDays: 0,
      longestDays: input.previousLongestDays ?? 0,
      lastActiveDate: null,
    };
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
      const missed = enumerateUtcDatesBetween(prev, curr);
      const allFrozen = missed.every((d) => input.freezeDays.has(d));
      run = allFrozen ? run + 1 : 1;
    }
    if (run > longest) {
      longest = run;
    }
    prev = curr;
  }

  return {
    currentDays: run,
    longestDays: longest,
    lastActiveDate: prev,
  };
}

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
