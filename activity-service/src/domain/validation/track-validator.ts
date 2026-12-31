import { TrackPoint } from '../types';

/** Domain error thrown by track validation. */
export class TrackValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly field = 'track',
  ) {
    super(message);
    this.name = 'TrackValidationError';
  }
}

export interface TrackValidationOptions {
  minPoints?: number;
  maxPoints?: number;
  maxUncompressedBytes?: number;
  /** Maximum accepted accuracy value at ingestion (points > 50 m are dropped from distance). */
  maxAccuracyInputM?: number;
}

const DEFAULT_MIN_POINTS = 2;
const DEFAULT_MAX_POINTS = 20_000;
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 20_971_520;
const DEFAULT_MAX_ACCURACY_INPUT_M = 1_000;

/**
 * Validates raw track JSON payload and every GPS sample.
 * Rules: 2..20000 points, valid lat [-90, 90] and lng [-180, 180],
 * strictly increasing finite t (>= 0), acc in [0, 1000] if provided,
 * finite alt if provided.
 */
export function validateTrack(
  points: unknown,
  opts: TrackValidationOptions = {},
  rawBytes?: number,
): TrackPoint[] {
  const minPoints = opts.minPoints ?? DEFAULT_MIN_POINTS;
  const maxPoints = opts.maxPoints ?? DEFAULT_MAX_POINTS;
  const maxUncompressedBytes = opts.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxAccuracyInputM = opts.maxAccuracyInputM ?? DEFAULT_MAX_ACCURACY_INPUT_M;

  if (rawBytes !== undefined && rawBytes > maxUncompressedBytes) {
    throw new TrackValidationError(
      'TRACK_TOO_LARGE',
      `Uncompressed track (${rawBytes} bytes) exceeds ${maxUncompressedBytes} bytes.`,
      'track',
    );
  }

  if (!Array.isArray(points)) {
    throw new TrackValidationError(
      'INVALID_TRACK_FORMAT',
      'Track must be an array of points.',
      'track',
    );
  }

  if (points.length < minPoints) {
    throw new TrackValidationError(
      'TOO_FEW_POINTS',
      `Track has ${points.length} point(s); minimum is ${minPoints}.`,
      'track',
    );
  }

  if (points.length > maxPoints) {
    throw new TrackValidationError(
      'TOO_MANY_POINTS',
      `Track has ${points.length} points; maximum is ${maxPoints}.`,
      'track',
    );
  }

  const validated: TrackPoint[] = new Array(points.length);
  let prevT = -Infinity;

  for (let i = 0; i < points.length; i++) {
    const raw = points[i] as Record<string, unknown> | null;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TrackValidationError(
        'INVALID_POINT',
        `Point at index ${i} must be an object.`,
        `track[${i}]`,
      );
    }

    const lat = raw.lat;
    const lng = raw.lng;
    const t = raw.t;
    const acc = raw.acc;
    const alt = raw.alt;

    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw new TrackValidationError(
        'INVALID_LATITUDE',
        `Point ${i} has invalid lat: must be in [-90, 90].`,
        `track[${i}].lat`,
      );
    }

    if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      throw new TrackValidationError(
        'INVALID_LONGITUDE',
        `Point ${i} has invalid lng: must be in [-180, 180].`,
        `track[${i}].lng`,
      );
    }

    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) {
      throw new TrackValidationError(
        'INVALID_TIMESTAMP',
        `Point ${i} has invalid t: must be a finite number >= 0.`,
        `track[${i}].t`,
      );
    }

    if (i > 0 && t <= prevT) {
      throw new TrackValidationError(
        'NON_INCREASING_TIMESTAMP',
        `Point ${i} timestamp t=${t} is not strictly greater than previous t=${prevT}.`,
        `track[${i}].t`,
      );
    }
    prevT = t;

    if (acc !== undefined) {
      if (typeof acc !== 'number' || !Number.isFinite(acc) || acc < 0 || acc > maxAccuracyInputM) {
        throw new TrackValidationError(
          'INVALID_ACCURACY',
          `Point ${i} has invalid acc: must be in [0, ${maxAccuracyInputM}].`,
          `track[${i}].acc`,
        );
      }
    }

    if (alt !== undefined) {
      if (typeof alt !== 'number' || !Number.isFinite(alt)) {
        throw new TrackValidationError(
          'INVALID_ALTITUDE',
          `Point ${i} has invalid alt: must be a finite number.`,
          `track[${i}].alt`,
        );
      }
    }

    validated[i] = {
      lat,
      lng,
      t,
      ...(acc !== undefined ? { acc } : {}),
      ...(alt !== undefined ? { alt } : {}),
    };
  }

  return validated;
}

export interface RaceWindowFilterResult {
  points: TrackPoint[];
  startedAt: Date;
  endedAt: Date;
  durationS: number;
  filteredOutCount: number;
}

/**
 * Keeps only GPS points whose timestamps fall inside [windowStart, windowEnd] (inclusive).
 * Rebases relative timestamps to the first kept point and clamps activity timestamps/duration.
 */
export function filterTrackPointsToWindow(params: {
  points: readonly TrackPoint[];
  startedAt: Date;
  endedAt: Date;
  durationS: number;
  windowStart: Date;
  windowEnd?: Date | null;
}): RaceWindowFilterResult {
  const startMs = params.windowStart.getTime();
  const endMs = params.windowEnd ? params.windowEnd.getTime() : null;
  const activityStartMs = params.startedAt.getTime();

  const resolved: Array<{ pt: TrackPoint; absMs: number; isEpoch: boolean }> = [];
  for (const pt of params.points) {
    const isEpoch = pt.t >= 1_000_000_000;
    const absMs = isEpoch ? pt.t * 1000 : activityStartMs + pt.t * 1000;
    if (absMs >= startMs && (endMs === null || absMs <= endMs)) {
      resolved.push({ pt, absMs, isEpoch });
    }
  }

  if (resolved.length < 2) {
    throw new TrackValidationError(
      'RACE_TRACK_OUTSIDE_WINDOW',
      'Fewer than 2 GPS track points fall inside the race time window.',
      'track',
    );
  }

  const firstMs = resolved[0].absMs;
  const lastMs = resolved[resolved.length - 1].absMs;
  const points: TrackPoint[] = resolved.map((entry) => ({
    ...entry.pt,
    t: entry.isEpoch ? entry.pt.t : Math.max(0, (entry.absMs - firstMs) / 1000),
  }));

  const effectiveStartedAt = new Date(firstMs);
  const effectiveEndedAt = new Date(Math.max(firstMs + 1000, lastMs));
  const spanS = Math.max(
    1,
    Math.round((effectiveEndedAt.getTime() - effectiveStartedAt.getTime()) / 1000),
  );
  const effectiveDurationS = Math.min(params.durationS, spanS);

  return {
    points,
    startedAt: effectiveStartedAt,
    endedAt: effectiveEndedAt,
    durationS: effectiveDurationS,
    filteredOutCount: params.points.length - points.length,
  };
}
