/** Allowed activity categories. */
export type ActivityType = 'run' | 'walk' | 'treadmill';

/** Verification lifecycle states. */
export type ActivityStatus = 'pending' | 'verified' | 'needs_review' | 'rejected' | 'left';

/** Single GPS track sample submitted by the client. */
export interface TrackPoint {
  lat: number;
  lng: number;
  /** Monotonically increasing timestamp in seconds (Unix epoch or elapsed). */
  t: number;
  /** Optional horizontal accuracy in metres (>= 0). */
  acc?: number;
  /** Optional altitude in metres above sea level. */
  alt?: number;
}

/** Per-kilometre split entry (runs only). */
export interface Split {
  /** 1-based kilometre index. */
  km_index: number;
  /** Elapsed seconds spent completing this kilometre. */
  split_s: number;
}

/** Result of computing track distance after filtering inaccurate points. */
export interface TrackDistanceResult {
  computed_distance_m: number;
  dropped_points: number;
  kept_points: TrackPoint[];
}
