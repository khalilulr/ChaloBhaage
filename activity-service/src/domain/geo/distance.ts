import { haversineMetres } from './haversine';

export interface TrackPoint {
  lat: number;
  lon: number;
  ts: number; // Unix seconds
  alt?: number; // metres
}

/** Sum haversine distances for a polyline of track points. */
export function computeDistance(points: TrackPoint[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineMetres(
      points[i - 1].lat, points[i - 1].lon,
      points[i].lat,     points[i].lon,
    );
  }
  return total;
}
