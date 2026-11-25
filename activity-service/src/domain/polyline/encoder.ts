import { TrackPoint } from '../geo/distance';

/**
 * Google Encoded Polyline Algorithm (precision 5).
 * Encodes lat/lon pairs; altitude and timestamps are not encoded.
 * Full implementation in Step 2.
 */
export function encodePolyline(points: TrackPoint[]): string {
  let result = '';
  let prevLat = 0;
  let prevLon = 0;

  for (const p of points) {
    result += encodeValue(Math.round(p.lat * 1e5) - prevLat);
    result += encodeValue(Math.round(p.lon * 1e5) - prevLon);
    prevLat = Math.round(p.lat * 1e5);
    prevLon = Math.round(p.lon * 1e5);
  }

  return result;
}

function encodeValue(value: number): string {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let encoded = '';
  while (v >= 0x20) {
    encoded += String.fromCharCode(((v & 0x1f) | 0x20) + 63);
    v >>= 5;
  }
  encoded += String.fromCharCode(v + 63);
  return encoded;
}
