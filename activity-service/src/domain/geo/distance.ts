import { TrackDistanceResult, TrackPoint } from '../types';
import { haversineMetres } from './haversine';

export const DEFAULT_MAX_ACCURACY_M = 50;

/**
 * Filters out points whose horizontal accuracy exceeds `maxAccuracyM`.
 * Points without an `acc` field are kept.
 */
export function filterAccuratePoints(
  points: readonly TrackPoint[],
  maxAccuracyM = DEFAULT_MAX_ACCURACY_M,
): { kept: TrackPoint[]; dropped: number } {
  const kept: TrackPoint[] = [];
  let dropped = 0;

  for (const point of points) {
    if (point.acc !== undefined && point.acc > maxAccuracyM) {
      dropped += 1;
    } else {
      kept.push(point);
    }
  }

  return { kept, dropped };
}

/**
 * Drops points with accuracy > `maxAccuracyM` (default 50 m) and sums
 * Haversine segments between consecutive kept points.
 */
export function computeTrackDistance(
  points: readonly TrackPoint[],
  maxAccuracyM = DEFAULT_MAX_ACCURACY_M,
): TrackDistanceResult {
  const { kept, dropped } = filterAccuratePoints(points, maxAccuracyM);

  let computedDistanceM = 0;
  for (let i = 1; i < kept.length; i++) {
    computedDistanceM += haversineMetres(
      kept[i - 1].lat,
      kept[i - 1].lng,
      kept[i].lat,
      kept[i].lng,
    );
  }

  return {
    computed_distance_m: computedDistanceM,
    dropped_points: dropped,
    kept_points: kept,
  };
}
