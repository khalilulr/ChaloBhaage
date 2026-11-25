import { TrackPoint } from '../geo/distance';

/** Errors thrown by the track validator. */
export class TrackValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TrackValidationError';
  }
}

export interface TrackValidationOptions {
  maxPoints: number;
  maxUncompressedBytes: number;
}

/**
 * Validates a decoded track array.
 * Full implementation with property tests in Step 2.
 */
export function validateTrack(
  points: unknown,
  raw: Buffer,
  opts: TrackValidationOptions,
): TrackPoint[] {
  if (!Array.isArray(points)) {
    throw new TrackValidationError('INVALID_FORMAT', 'Track must be a JSON array.');
  }

  if (raw.length > opts.maxUncompressedBytes) {
    throw new TrackValidationError(
      'TOO_LARGE',
      `Uncompressed track exceeds ${opts.maxUncompressedBytes} bytes.`,
    );
  }

  if (points.length > opts.maxPoints) {
    throw new TrackValidationError(
      'TOO_MANY_POINTS',
      `Track has ${points.length} points; maximum is ${opts.maxPoints}.`,
    );
  }

  // TODO Step 2: validate each point's shape and coordinate bounds
  return points as TrackPoint[];
}
