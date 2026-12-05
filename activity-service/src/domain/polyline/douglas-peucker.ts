import { TrackPoint } from '../types';

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;

export const DEFAULT_DP_TOLERANCE_M = 5;
export const DEFAULT_DP_MAX_POINTS = 500;
export const DEFAULT_PRE_DECIMATE_MAX_POINTS = 5_000;

/**
 * Uniformly samples at most `maxPoints` from a large track while preserving first and last points.
 */
export function preDecimateTrack(
  points: readonly TrackPoint[],
  maxPoints = DEFAULT_PRE_DECIMATE_MAX_POINTS,
): TrackPoint[] {
  const targetMax = Math.max(2, maxPoints);
  if (points.length <= targetMax) {
    return [...points];
  }
  const sampled: TrackPoint[] = new Array(targetMax);
  sampled[0] = points[0];
  const step = (points.length - 1) / (targetMax - 1);
  for (let i = 1; i < targetMax - 1; i++) {
    sampled[i] = points[Math.round(i * step)];
  }
  sampled[targetMax - 1] = points[points.length - 1];
  return sampled;
}

/**
 * Perpendicular distance in metres from point `p` to line segment `ab`
 * using a local equirectangular tangent-plane projection.
 */
export function pointToSegmentDistanceM(p: TrackPoint, a: TrackPoint, b: TrackPoint): number {
  const refLatRad = (a.lat + b.lat) * 0.5 * DEG_TO_RAD;
  const cosLat = Math.cos(refLatRad);

  const ax = a.lng * DEG_TO_RAD * cosLat * EARTH_RADIUS_M;
  const ay = a.lat * DEG_TO_RAD * EARTH_RADIUS_M;
  const bx = b.lng * DEG_TO_RAD * cosLat * EARTH_RADIUS_M;
  const by = b.lat * DEG_TO_RAD * EARTH_RADIUS_M;
  const px = p.lng * DEG_TO_RAD * cosLat * EARTH_RADIUS_M;
  const py = p.lat * DEG_TO_RAD * EARTH_RADIUS_M;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;

  if (lenSq === 0) {
    return Math.hypot(px - ax, py - ay);
  }

  const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;

  return Math.hypot(px - projX, py - projY);
}

function runDouglasPeucker(points: readonly TrackPoint[], toleranceM: number): TrackPoint[] {
  const n = points.length;
  if (n <= 2) {
    return [...points];
  }

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  // Iterative stack avoids call-stack overflow on 100k-point tracks
  const stack: Array<[number, number]> = [[0, n - 1]];

  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;

    let maxDist = -1;
    let maxIdx = -1;
    const a = points[start];
    const b = points[end];

    for (let i = start + 1; i < end; i++) {
      const d = pointToSegmentDistanceM(points[i], a, b);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }

    if (maxDist > toleranceM && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const result: TrackPoint[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i] === 1) {
      result.push(points[i]);
    }
  }
  return result;
}

/**
 * Simplifies a track using Douglas-Peucker (default ~5 m tolerance),
 * adaptively increasing tolerance if needed so the output does not exceed `maxPoints` (default 500).
 * Always preserves the first and last point when input length >= 2.
 */
export function douglasPeucker(
  points: readonly TrackPoint[],
  toleranceM = DEFAULT_DP_TOLERANCE_M,
  maxPoints = DEFAULT_DP_MAX_POINTS,
  preDecimateMaxPoints = DEFAULT_PRE_DECIMATE_MAX_POINTS,
): TrackPoint[] {
  if (points.length <= 2) {
    return [...points];
  }

  const working =
    preDecimateMaxPoints > 0 && points.length > preDecimateMaxPoints
      ? preDecimateTrack(points, preDecimateMaxPoints)
      : points;

  const targetMax = Math.max(2, maxPoints);
  let tol = Math.max(0, toleranceM);
  let simplified = runDouglasPeucker(working, tol);

  let iterations = 0;
  while (simplified.length > targetMax && iterations < 25) {
    tol = tol === 0 ? 1 : tol * 1.5;
    simplified = runDouglasPeucker(simplified, tol);
    iterations += 1;
  }

  // Uniform fallback cap if high-frequency oscillations remain above maxPoints
  if (simplified.length > targetMax) {
    const sampled: TrackPoint[] = [simplified[0]];
    const step = (simplified.length - 1) / (targetMax - 1);
    for (let i = 1; i < targetMax - 1; i++) {
      sampled.push(simplified[Math.round(i * step)]);
    }
    sampled.push(simplified[simplified.length - 1]);
    return sampled;
  }

  return simplified;
}
