import { TrackPoint } from '../geo/distance';
import { haversineMetres } from '../geo/haversine';

export interface Split {
  km_index: number; // 1-based
  split_s: number;  // seconds for this kilometre
}

/**
 * Compute per-kilometre splits from a GPS track.
 * Only called for runs (not walks, not treadmill).
 * Full implementation with edge-case tests in Step 2.
 */
export function computeSplits(points: TrackPoint[]): Split[] {
  if (points.length < 2) return [];

  const splits: Split[] = [];
  let accumulated = 0;
  let kmIndex = 1;
  let segStart = points[0].ts;
  let prev = points[0];

  for (let i = 1; i < points.length; i++) {
    const curr = points[i];
    const d = haversineMetres(prev.lat, prev.lon, curr.lat, curr.lon);
    accumulated += d;

    while (accumulated >= kmIndex * 1000) {
      // Interpolate timestamp at the exact kilometre boundary
      const excess = accumulated - kmIndex * 1000;
      const segD = haversineMetres(prev.lat, prev.lon, curr.lat, curr.lon);
      const fraction = segD > 0 ? (d - excess) / segD : 1;
      const kmTime = prev.ts + (curr.ts - prev.ts) * fraction;
      splits.push({ km_index: kmIndex, split_s: Math.round(kmTime - segStart) });
      segStart = kmTime;
      kmIndex++;
    }

    prev = curr;
  }

  return splits;
}
