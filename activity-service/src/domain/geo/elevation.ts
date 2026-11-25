import { TrackPoint } from './distance';

/** Compute cumulative elevation gain from a sequence of track points. */
export function computeElevationGain(points: TrackPoint[]): number {
  let gain = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1].alt;
    const curr = points[i].alt;
    if (prev !== undefined && curr !== undefined && curr > prev) {
      gain += curr - prev;
    }
  }
  return gain;
}
