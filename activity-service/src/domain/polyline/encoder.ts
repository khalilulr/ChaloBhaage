import { TrackPoint } from '../types';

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

/**
 * Encodes coordinates using Google's Encoded Polyline Algorithm (precision 5).
 */
export function encodePolyline(points: ReadonlyArray<Pick<TrackPoint, 'lat' | 'lng'>>): string {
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

/**
 * Decodes a precision-5 Google Encoded Polyline string into `{ lat, lng }[]`.
 */
export function decodePolyline(encoded: string): Array<{ lat: number; lng: number }> {
  const coords: Array<{ lat: number; lng: number }> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte: number;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);

    lat += (result & 1) !== 0 ? ~(result >> 1) : result >> 1;

    if (index >= encoded.length) break;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);

    lng += (result & 1) !== 0 ? ~(result >> 1) : result >> 1;

    coords.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }

  return coords;
}
