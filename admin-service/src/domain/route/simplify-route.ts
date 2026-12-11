import { Readable } from 'stream';
import { createGunzip } from 'zlib';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

export interface LatLngPoint {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const DEFAULT_TOLERANCE_M = 5;
const DEFAULT_MAX_POINTS = 500;
const DEFAULT_PRE_DECIMATE_MAX_POINTS = 5_000;

/**
 * Safely gunzips (when gzip-magic bytes are present) or reads plain JSON buffer,
 * enforcing `maxUncompressedBytes` during streaming decompression.
 */
export async function decodeTrackBuffer(
  buffer: Buffer,
  maxUncompressedBytes: number,
): Promise<LatLngPoint[]> {
  let jsonText: string;

  const isGzip = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  if (isGzip) {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const gunzip = createGunzip();
      const source = Readable.from(buffer);

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        source.destroy();
        gunzip.destroy();
        reject(err);
      };

      gunzip.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > maxUncompressedBytes) {
          fail(
            new AppException(
              ErrorCode.TRACK_TOO_LARGE,
              `Decompressed track exceeds limit of ${maxUncompressedBytes} bytes`,
            ),
          );
          return;
        }
        chunks.push(chunk);
      });

      gunzip.on('error', () => {
        fail(new AppException(ErrorCode.BAD_GATEWAY, 'Invalid gzip track payload from activity'));
      });

      gunzip.on('end', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      source.on('error', () => {
        fail(new AppException(ErrorCode.BAD_GATEWAY, 'Failed reading gzip track stream'));
      });

      source.pipe(gunzip);
    });

    jsonText = Buffer.concat(chunks).toString('utf8');
  } else {
    if (buffer.length > maxUncompressedBytes) {
      throw new AppException(
        ErrorCode.TRACK_TOO_LARGE,
        `Track payload exceeds limit of ${maxUncompressedBytes} bytes`,
      );
    }
    jsonText = buffer.toString('utf8');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new AppException(ErrorCode.BAD_GATEWAY, 'Track payload from activity is not valid JSON');
  }

  const rawPoints = extractPointArray(parsed);
  return normalizePoints(rawPoints);
}

function extractPointArray(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed !== null && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj['points'])) {
      return obj['points'];
    }
    if (Array.isArray(obj['track'])) {
      return obj['track'];
    }
  }
  return [];
}

function normalizePoints(raw: unknown[]): LatLngPoint[] {
  const out: LatLngPoint[] = [];
  for (const item of raw) {
    if (Array.isArray(item) && item.length >= 2) {
      const lat = Number(item[0]);
      const lng = Number(item[1]);
      if (isValidLatLng(lat, lng)) {
        out.push({ lat, lng });
      }
    } else if (item !== null && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const lat = Number(obj['lat'] ?? obj['latitude']);
      const lng = Number(obj['lng'] ?? obj['lon'] ?? obj['longitude']);
      if (isValidLatLng(lat, lng)) {
        out.push({ lat, lng });
      }
    }
  }
  return out;
}

function isValidLatLng(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function preDecimate(points: readonly LatLngPoint[], maxPoints: number): LatLngPoint[] {
  const targetMax = Math.max(2, maxPoints);
  if (points.length <= targetMax) {
    return [...points];
  }
  const sampled: LatLngPoint[] = new Array(targetMax);
  sampled[0] = points[0];
  const step = (points.length - 1) / (targetMax - 1);
  for (let i = 1; i < targetMax - 1; i++) {
    sampled[i] = points[Math.round(i * step)];
  }
  sampled[targetMax - 1] = points[points.length - 1];
  return sampled;
}

function pointToSegmentDistanceM(p: LatLngPoint, a: LatLngPoint, b: LatLngPoint): number {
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

function runDouglasPeucker(points: readonly LatLngPoint[], toleranceM: number): LatLngPoint[] {
  const n = points.length;
  if (n <= 2) {
    return [...points];
  }

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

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

  const result: LatLngPoint[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i] === 1) {
      result.push(points[i]);
    }
  }
  return result;
}

/**
 * Simplifies raw track points using adaptive Douglas-Peucker to at most `maxPoints` (default 500)
 * and returns compact `[lat, lng]` coordinate tuples.
 */
export function simplifyRouteToTuples(
  points: readonly LatLngPoint[],
  maxPoints = DEFAULT_MAX_POINTS,
  toleranceM = DEFAULT_TOLERANCE_M,
): Array<[number, number]> {
  if (points.length === 0) {
    return [];
  }
  if (points.length <= 2) {
    return points.slice(0, maxPoints).map((p) => [p.lat, p.lng]);
  }

  const working =
    points.length > DEFAULT_PRE_DECIMATE_MAX_POINTS
      ? preDecimate(points, DEFAULT_PRE_DECIMATE_MAX_POINTS)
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

  if (simplified.length > targetMax) {
    const sampled: LatLngPoint[] = [simplified[0]];
    const step = (simplified.length - 1) / (targetMax - 1);
    for (let i = 1; i < targetMax - 1; i++) {
      sampled.push(simplified[Math.round(i * step)]);
    }
    sampled.push(simplified[simplified.length - 1]);
    simplified = sampled;
  }

  return simplified.map((p) => [p.lat, p.lng]);
}
