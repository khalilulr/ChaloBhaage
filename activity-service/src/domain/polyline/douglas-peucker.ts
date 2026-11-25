import { TrackPoint } from '../geo/distance';
import { haversineMetres } from '../geo/haversine';

/**
 * Douglas-Peucker line simplification.
 * Full implementation + tests in Step 2.
 */
export function douglasPeucker(points: TrackPoint[], tolerance: number): TrackPoint[] {
  if (points.length <= 2) return points;

  let maxDist = 0;
  let maxIdx = 0;
  const end = points.length - 1;

  for (let i = 1; i < end; i++) {
    const d = perpendicularDistance(points[i], points[0], points[end]);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }

  if (maxDist > tolerance) {
    const left = douglasPeucker(points.slice(0, maxIdx + 1), tolerance);
    const right = douglasPeucker(points.slice(maxIdx), tolerance);
    return [...left.slice(0, -1), ...right];
  }

  return [points[0], points[end]];
}

function perpendicularDistance(p: TrackPoint, a: TrackPoint, b: TrackPoint): number {
  const ab = haversineMetres(a.lat, a.lon, b.lat, b.lon);
  if (ab === 0) return haversineMetres(p.lat, p.lon, a.lat, a.lon);
  const ap = haversineMetres(a.lat, a.lon, p.lat, p.lon);
  const bp = haversineMetres(b.lat, b.lon, p.lat, p.lon);
  const s = (ap + bp + ab) / 2;
  const area = Math.sqrt(Math.max(0, s * (s - ap) * (s - bp) * (s - ab)));
  return (2 * area) / ab;
}
