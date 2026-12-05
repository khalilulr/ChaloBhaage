import { ActivityType, TrackPoint } from '../types';
import { validateTrack, TrackValidationOptions } from './track-validator';

export const CLIENT_RUN_ID_REGEX = /^[A-Za-z0-9-]{8,64}$/;
export const ALLOWED_ACTIVITY_TYPES: readonly ActivityType[] = ['run', 'walk', 'treadmill'];

export class ActivityValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly field: string,
  ) {
    super(message);
    this.name = 'ActivityValidationError';
  }
}

export interface ActivityValidationInput {
  activity_type: string;
  client_run_id: string;
  started_at: Date | string;
  ended_at: Date | string;
  reported_distance_m?: number | null;
  distance_m?: number | null;
  duration_s?: number | null;
  steps?: number | null;
  source?: string | null;
  room_id?: string | null;
  track?: unknown;
}

export interface ActivityValidationOptions {
  now?: Date;
  maxActivityAgeDays?: number;
  futureSkewS?: number;
  maxDistanceM?: number;
  maxDurationS?: number;
  trackOpts?: TrackValidationOptions;
  /** Server-computed distance (used to enforce 0..250000 m on GPS tracks if provided). */
  computedDistanceM?: number;
}

export interface ValidatedActivity {
  activity_type: ActivityType;
  client_run_id: string;
  started_at: Date;
  ended_at: Date;
  duration_s: number;
  track?: TrackPoint[];
}

function parseDate(value: Date | string, field: string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ActivityValidationError(
      'INVALID_DATE',
      `${field} must be a valid ISO timestamp.`,
      field,
    );
  }
  return date;
}

/**
 * Validates activity metadata and type-specific rules purely in the domain layer.
 */
export function validateActivity(
  input: ActivityValidationInput,
  opts: ActivityValidationOptions = {},
): ValidatedActivity {
  const now = opts.now ?? new Date();
  const maxActivityAgeDays = opts.maxActivityAgeDays ?? 14;
  const futureSkewS = opts.futureSkewS ?? 300;
  const maxDistanceM = opts.maxDistanceM ?? 250_000;
  const maxDurationS = opts.maxDurationS ?? 86_400;

  if (!ALLOWED_ACTIVITY_TYPES.includes(input.activity_type as ActivityType)) {
    throw new ActivityValidationError(
      'INVALID_ACTIVITY_TYPE',
      `activity_type must be one of: ${ALLOWED_ACTIVITY_TYPES.join(', ')}.`,
      'activity_type',
    );
  }
  const activityType = input.activity_type as ActivityType;

  if (typeof input.client_run_id !== 'string' || !CLIENT_RUN_ID_REGEX.test(input.client_run_id)) {
    throw new ActivityValidationError(
      'INVALID_CLIENT_RUN_ID',
      'client_run_id must be 8 to 64 characters using letters, digits, and hyphens only.',
      'client_run_id',
    );
  }

  const startedAt = parseDate(input.started_at, 'started_at');
  const endedAt = parseDate(input.ended_at, 'ended_at');

  if (startedAt.getTime() >= endedAt.getTime()) {
    throw new ActivityValidationError(
      'INVALID_TIME_RANGE',
      'started_at must be strictly before ended_at.',
      'started_at',
    );
  }

  const maxFutureMs = now.getTime() + futureSkewS * 1000;
  if (endedAt.getTime() > maxFutureMs || startedAt.getTime() > maxFutureMs) {
    throw new ActivityValidationError(
      'FUTURE_TIMESTAMP',
      `Activity timestamps cannot exceed current time by more than ${futureSkewS} seconds.`,
      endedAt.getTime() > maxFutureMs ? 'ended_at' : 'started_at',
    );
  }

  const minAgeMs = now.getTime() - maxActivityAgeDays * 86_400 * 1000;
  if (startedAt.getTime() < minAgeMs) {
    throw new ActivityValidationError(
      'ACTIVITY_TOO_OLD',
      `started_at cannot be older than ${maxActivityAgeDays} days.`,
      'started_at',
    );
  }

  const windowDurationS = (endedAt.getTime() - startedAt.getTime()) / 1000;
  const derivedDurationS = Math.round(windowDurationS);
  const durationS =
    input.duration_s !== undefined && input.duration_s !== null
      ? input.duration_s
      : derivedDurationS;

  if (
    typeof durationS !== 'number' ||
    !Number.isFinite(durationS) ||
    durationS < 1 ||
    durationS > maxDurationS
  ) {
    throw new ActivityValidationError(
      'INVALID_DURATION',
      `duration_s must be between 1 and ${maxDurationS} seconds.`,
      'duration_s',
    );
  }

  if (durationS > windowDurationS + 5) {
    throw new ActivityValidationError(
      'VALIDATION_FAILED',
      'duration_s must not exceed (ended_at - started_at) by more than 5 seconds.',
      'duration_s',
    );
  }

  const clientDistance = input.distance_m ?? input.reported_distance_m;
  if (clientDistance !== undefined && clientDistance !== null) {
    if (
      typeof clientDistance !== 'number' ||
      !Number.isFinite(clientDistance) ||
      clientDistance < 0 ||
      clientDistance > maxDistanceM
    ) {
      throw new ActivityValidationError(
        'INVALID_DISTANCE',
        `Distance must be between 0 and ${maxDistanceM} metres.`,
        'distance_m',
      );
    }
  }

  if (opts.computedDistanceM !== undefined) {
    if (
      !Number.isFinite(opts.computedDistanceM) ||
      opts.computedDistanceM < 0 ||
      opts.computedDistanceM > maxDistanceM
    ) {
      throw new ActivityValidationError(
        'INVALID_DISTANCE',
        `Computed distance must be between 0 and ${maxDistanceM} metres.`,
        'track',
      );
    }
  }

  if (activityType === 'walk') {
    if (
      input.steps === undefined ||
      input.steps === null ||
      typeof input.steps !== 'number' ||
      !Number.isInteger(input.steps) ||
      input.steps < 0
    ) {
      throw new ActivityValidationError(
        'STEPS_REQUIRED',
        'Walk activities require a non-negative integer steps count.',
        'steps',
      );
    }
  }

  if (activityType === 'treadmill') {
    if (input.room_id !== undefined && input.room_id !== null) {
      throw new ActivityValidationError(
        'ROOM_NOT_ALLOWED',
        'Treadmill activities cannot belong to a room (room_id must be omitted).',
        'room_id',
      );
    }

    if (typeof input.source !== 'string' || input.source.trim().length === 0) {
      throw new ActivityValidationError(
        'SOURCE_REQUIRED',
        'Treadmill activities require a non-empty source.',
        'source',
      );
    }

    const treadmillDistance = input.distance_m ?? input.reported_distance_m;
    if (
      treadmillDistance === undefined ||
      treadmillDistance === null ||
      typeof treadmillDistance !== 'number' ||
      !Number.isFinite(treadmillDistance) ||
      treadmillDistance < 0 ||
      treadmillDistance > maxDistanceM
    ) {
      throw new ActivityValidationError(
        'DISTANCE_REQUIRED',
        `Treadmill activities require distance between 0 and ${maxDistanceM} metres.`,
        'distance_m',
      );
    }

    if (
      input.duration_s === undefined ||
      input.duration_s === null ||
      typeof input.duration_s !== 'number' ||
      !Number.isFinite(input.duration_s) ||
      input.duration_s < 1 ||
      input.duration_s > maxDurationS
    ) {
      throw new ActivityValidationError(
        'DURATION_REQUIRED',
        `Treadmill activities require duration_s between 1 and ${maxDurationS} seconds.`,
        'duration_s',
      );
    }

    return {
      activity_type: activityType,
      client_run_id: input.client_run_id,
      started_at: startedAt,
      ended_at: endedAt,
      duration_s: Math.round(durationS),
    };
  }

  // GPS activities ('run' and 'walk') require a valid track
  const validatedTrack = validateTrack(input.track, opts.trackOpts);

  return {
    activity_type: activityType,
    client_run_id: input.client_run_id,
    started_at: startedAt,
    ended_at: endedAt,
    duration_s: Math.round(durationS),
    track: validatedTrack,
  };
}
