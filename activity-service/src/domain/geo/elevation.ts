import { TrackPoint } from '../types';
import { DEFAULT_MAX_ACCURACY_M, filterAccuratePoints } from './distance';

/**
 * Applies a centered moving-average filter of width `windowSize` (default 3)
 * to smooth GPS elevation noise while preserving endpoints.
 */
export function smoothAltitudes(alts: readonly number[], windowSize = 3): number[] {
  if (alts.length <= 2 || windowSize <= 1) {
    return [...alts];
  }

  const half = Math.floor(windowSize / 2);
  const smoothed: number[] = [];

  for (let i = 0; i < alts.length; i++) {
    if (i === 0 || i === alts.length - 1) {
      smoothed.push(alts[i]);
      continue;
    }
    const start = Math.max(0, i - half);
    const end = Math.min(alts.length - 1, i + half);
    let sum = 0;
    for (let j = start; j <= end; j++) {
      sum += alts[j];
    }
    smoothed.push(sum / (end - start + 1));
  }

  return smoothed;
}

/**
 * Computes cumulative positive elevation gain in metres after light altitude
 * smoothing. Returns null if no kept point contains altitude data.
 */
export function computeElevationGain(
  points: readonly TrackPoint[],
  maxAccuracyM = DEFAULT_MAX_ACCURACY_M,
): number | null {
  const { kept } = filterAccuratePoints(points, maxAccuracyM);
  const altitudes = kept
    .map((p) => p.alt)
    .filter((alt): alt is number => alt !== undefined && Number.isFinite(alt));

  if (altitudes.length === 0) {
    return null;
  }

  if (altitudes.length === 1) {
    return 0;
  }

  const smoothed = smoothAltitudes(altitudes, 3);
  let gain = 0;

  for (let i = 1; i < smoothed.length; i++) {
    const diff = smoothed[i] - smoothed[i - 1];
    if (diff > 0) {
      gain += diff;
    }
  }

  return gain;
}
