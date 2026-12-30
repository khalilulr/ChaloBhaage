export type NormalizedPoint = [number, number];

export interface RoutePreview {
  points: NormalizedPoint[];
}

/**
 * Decodes a Google Encoded Polyline (precision 5) into `{lat, lng}` pairs.
 */
function decodePolyline(encoded: string): Array<{ lat: number; lng: number }> {
  const points: Array<{ lat: number; lng: number }> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      if (index >= encoded.length) return points;
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lat += (result & 1) !== 0 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      if (index >= encoded.length) return points;
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lng += (result & 1) !== 0 ? ~(result >> 1) : result >> 1;

    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }

  return points;
}

/**
 * Builds a normalized `[0..1, 0..1]` route silhouette for the activity detail map
 * without exposing raw latitude/longitude coordinates.
 */
export function buildNormalizedRoutePreview(
  routePolyline: string | null | undefined,
  maxPoints = 64,
): RoutePreview | null {
  if (!routePolyline || routePolyline.trim().length === 0) {
    return null;
  }

  const raw = decodePolyline(routePolyline);
  if (raw.length < 2) {
    return null;
  }

  const sampled: Array<{ lat: number; lng: number }> = [];
  if (raw.length <= maxPoints || maxPoints < 2) {
    sampled.push(...raw);
  } else {
    const step = (raw.length - 1) / (maxPoints - 1);
    for (let i = 0; i < maxPoints - 1; i++) {
      sampled.push(raw[Math.round(i * step)]);
    }
    sampled.push(raw[raw.length - 1]);
  }

  const avgLat = sampled.reduce((sum, p) => sum + p.lat, 0) / sampled.length;
  const cosLat = Math.max(0.1, Math.cos((avgLat * Math.PI) / 180));
  const projected = sampled.map((p) => ({ x: p.lng * cosLat, y: -p.lat }));

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of projected) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const maxSpan = Math.max(spanX, spanY);
  if (maxSpan <= 0) {
    return null;
  }

  const pad = 0.05;
  const usable = 1 - 2 * pad;
  const normW = (spanX / maxSpan) * usable;
  const normH = (spanY / maxSpan) * usable;
  const offsetX = (1 - normW) / 2;
  const offsetY = (1 - normH) / 2;

  const points: NormalizedPoint[] = projected.map((pt) => [
    Number((offsetX + ((pt.x - minX) / maxSpan) * usable).toFixed(4)),
    Number((offsetY + ((pt.y - minY) / maxSpan) * usable).toFixed(4)),
  ]);

  return { points };
}
