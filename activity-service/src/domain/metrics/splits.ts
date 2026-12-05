import { Split, TrackPoint } from '../types';
import { DEFAULT_MAX_ACCURACY_M, filterAccuratePoints } from '../geo/distance';
import { haversineMetres } from '../geo/haversine';

/**
 * Computes per-kilometre splits (runs only) from a GPS track.
 * Uses linear interpolation at exact 1000 m marks; omits any partial final km.
 * Cumulative flooring guarantees that the sum of split_s never exceeds track duration.
 */
export function computeSplits(
  points: readonly TrackPoint[],
  maxAccuracyM = DEFAULT_MAX_ACCURACY_M,
): Split[] {
  const { kept } = filterAccuratePoints(points, maxAccuracyM);
  if (kept.length < 2) {
    return [];
  }

  const startTime = kept[0].t;
  const splits: Split[] = [];
  let accumulated = 0;
  let kmIndex = 1;
  let prevCumulativeS = 0;

  for (let i = 1; i < kept.length; i++) {
    const prev = kept[i - 1];
    const curr = kept[i];
    const segDist = haversineMetres(prev.lat, prev.lng, curr.lat, curr.lng);
    const prevAccumulated = accumulated;
    accumulated += segDist;

    while (accumulated >= kmIndex * 1000 && segDist > 0) {
      const targetDist = kmIndex * 1000;
      const distIntoSeg = targetDist - prevAccumulated;
      const fraction = Math.min(1, Math.max(0, distIntoSeg / segDist));
      const kmElapsedS = prev.t - startTime + (curr.t - prev.t) * fraction;
      const cumulativeS = Math.floor(kmElapsedS);
      const splitS = Math.max(0, cumulativeS - prevCumulativeS);

      splits.push({ km_index: kmIndex, split_s: splitS });
      prevCumulativeS = cumulativeS;
      kmIndex += 1;
    }
  }

  return splits;
}
