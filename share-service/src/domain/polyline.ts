import { LatLngPoint } from './types';

/**
 * Decodes a Google Encoded Polyline string (precision 5) into `{ lat, lng }[]`.
 * Filters out any non-finite or out-of-range geographic coordinates.
 */
export function decodePolyline(encoded: string): LatLngPoint[] {
  if (!encoded) {
    return [];
  }

  const coords: LatLngPoint[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte: number;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0) {
        return coords;
      }
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);

    lat += (result & 1) !== 0 ? ~(result >> 1) : result >> 1;

    if (index >= encoded.length) {
      break;
    }

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0) {
        return coords;
      }
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);

    lng += (result & 1) !== 0 ? ~(result >> 1) : result >> 1;

    const decodedLat = lat / 1e5;
    const decodedLng = lng / 1e5;

    if (
      Number.isFinite(decodedLat) &&
      Number.isFinite(decodedLng) &&
      Math.abs(decodedLat) <= 90 &&
      Math.abs(decodedLng) <= 180
    ) {
      coords.push({ lat: decodedLat, lng: decodedLng });
    }
  }

  return coords;
}

/**
 * Encodes `{ lat, lng }[]` using Google's Encoded Polyline Algorithm (precision 5).
 */
export function encodePolyline(points: ReadonlyArray<LatLngPoint>): string {
  let result = '';
  let prevLat = 0;
  let prevLng = 0;

  for (const p of points) {
    const latE5 = Math.round(p.lat * 1e5);
    const lngE5 = Math.round(p.lng * 1e5);

    result += encodeSignedValue(latE5 - prevLat);
    result += encodeSignedValue(lngE5 - prevLng);

    prevLat = latE5;
    prevLng = lngE5;
  }

  return result;
}

function encodeSignedValue(value: number): string {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let encoded = '';
  while (v >= 0x20) {
    encoded += String.fromCharCode(((v & 0x1f) | 0x20) + 63);
    v >>= 5;
  }
  encoded += String.fromCharCode(v + 63);
  return encoded;
}
