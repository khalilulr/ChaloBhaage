import * as crypto from 'node:crypto';
import { decodePolyline } from './polyline';
import { LatLngPoint, NormalizedPoint, RoutePreview } from './types';

const EARTH_RADIUS_M = 6_371_000;

function haversineMeters(a: LatLngPoint, b: LatLngPoint): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Trims at least `trimMeters` from both the start and end of a route so true home/start/finish
 * coordinates cannot be reconstructed from the silhouette.
 * For short tracks where `2 * trimMeters` would erase too much of the route, falls back to
 * trimming 15% from each end while retaining at least 2 interior points when available.
 */
export function trimRoutePoints(points: readonly LatLngPoint[], trimMeters: number): LatLngPoint[] {
  if (points.length <= 2) {
    return [];
  }
  if (trimMeters <= 0) {
    return [...points];
  }

  const cum: number[] = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum[i - 1] + haversineMeters(points[i - 1], points[i]));
  }
  const totalDist = cum[cum.length - 1];
  if (totalDist <= 0) {
    return points.slice(1, points.length - 1);
  }

  const effectiveTrim = totalDist > trimMeters * 2.5 ? trimMeters : totalDist * 0.15;
  const startThreshold = effectiveTrim;
  const endThreshold = totalDist - effectiveTrim;

  const trimmed: LatLngPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    if (cum[i] >= startThreshold && cum[i] <= endThreshold) {
      trimmed.push(points[i]);
    }
  }

  if (trimmed.length >= 2) {
    return trimmed;
  }

  // Fallback for sparse 3-4 point test polylines: remove first and last points or take midpoints
  if (points.length >= 4) {
    return points.slice(1, points.length - 1);
  }
  return [
    {
      lat: (points[0].lat + points[1].lat) / 2,
      lng: (points[0].lng + points[1].lng) / 2,
    },
    {
      lat: (points[points.length - 2].lat + points[points.length - 1].lat) / 2,
      lng: (points[points.length - 2].lng + points[points.length - 1].lng) / 2,
    },
  ];
}

/**
 * Uniformly samples up to `maxPoints` while retaining start and end points of the trimmed segment.
 */
export function downsamplePoints<T>(points: readonly T[], maxPoints: number): T[] {
  if (points.length <= maxPoints || maxPoints < 2) {
    return [...points];
  }
  const out: T[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints - 1; i++) {
    out.push(points[Math.round(i * step)]);
  }
  out.push(points[points.length - 1]);
  return out;
}

function defaultCryptoRng(): number {
  return crypto.randomBytes(4).readUInt32BE(0) / 0x1_0000_0000;
}

/**
 * Deterministic CSPRNG-seeded PRNG (SHA-256 counter mode) so every card created from the
 * same source activity/race produces the exact same offset & jittered silhouette.
 * Prevents averaging multiple cards from the same run to recover the true route.
 */
export function createSeededRng(seed: string): () => number {
  let counter = 0;
  let buf: Buffer = Buffer.alloc(0);
  let offset = 0;

  return () => {
    if (offset + 4 > buf.length) {
      buf = crypto.createHash('sha256').update(`${seed}:${counter}`).digest();
      counter += 1;
      offset = 0;
    }
    const val = buf.readUInt32BE(offset);
    offset += 4;
    return val / 0x1_0000_0000;
  };
}

/**
 * Converts a raw Google Encoded Polyline into privacy-safe `[0..1, 0..1]` points:
 * 1. Trims start and end by `trimMeters`.
 * 2. Downsamples to `maxPoints`.
 * 3. Projects into local tangent plane, strips origin & Earth units, normalizes to `0..1`.
 * 4. Applies a deterministic offset and jitter (`jitterRatio`) seeded from the source id
 *    (when `seed` is provided) so repeated cards from the same route share one identical
 *    silhouette and cannot be averaged to recover the true route.
 */
export function buildPrivacySafeRoutePreview(
  routePolyline: string | null | undefined,
  opts: {
    trimMeters?: number;
    maxPoints?: number;
    jitterRatio?: number;
    seed?: string | null;
    rng?: () => number;
  } = {},
): RoutePreview {
  if (!routePolyline || routePolyline.trim().length === 0) {
    return { points: [] };
  }

  const rawPoints = decodePolyline(routePolyline);
  if (rawPoints.length < 2) {
    return { points: [] };
  }

  const trimMeters = opts.trimMeters ?? 150;
  const maxPoints = opts.maxPoints ?? 48;
  const jitterRatio = Math.max(0, Math.min(0.1, opts.jitterRatio ?? 0.03));
  const rng =
    opts.rng ??
    (opts.seed && opts.seed.trim().length > 0 ? createSeededRng(opts.seed) : defaultCryptoRng);

  const trimmed = trimRoutePoints(rawPoints, trimMeters);
  if (trimmed.length < 2) {
    return { points: [] };
  }

  const sampled = downsamplePoints(trimmed, maxPoints);
  const avgLat = sampled.reduce((sum, p) => sum + p.lat, 0) / sampled.length;
  const cosLat = Math.max(0.1, Math.cos((avgLat * Math.PI) / 180));

  const projected = sampled.map((p) => ({
    x: p.lng * cosLat,
    y: -p.lat,
  }));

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
    return { points: [] };
  }

  // Reserve outer padding so per-card random translation stays inside [0.02, 0.98]
  const usableSpan = 1 - 2 * jitterRatio - 0.06;
  const scaleFactor = usableSpan * (0.94 + rng() * 0.06);
  const normW = (spanX / maxSpan) * scaleFactor;
  const normH = (spanY / maxSpan) * scaleFactor;
  const baseOffsetX = (1 - normW) / 2 + (rng() * 2 - 1) * jitterRatio;
  const baseOffsetY = (1 - normH) / 2 + (rng() * 2 - 1) * jitterRatio;

  const clamp01 = (v: number) => Math.max(0.01, Math.min(0.99, v));

  const normalized: NormalizedPoint[] = projected.map((pt, idx) => {
    const endBoost = idx === 0 || idx === projected.length - 1 ? 1.0 : 0.45;
    const jx = (rng() * 2 - 1) * (jitterRatio * 0.35 * endBoost);
    const jy = (rng() * 2 - 1) * (jitterRatio * 0.35 * endBoost);
    const nx = clamp01(baseOffsetX + ((pt.x - minX) / maxSpan) * scaleFactor + jx);
    const ny = clamp01(baseOffsetY + ((pt.y - minY) / maxSpan) * scaleFactor + jy);
    return [Number(nx.toFixed(4)), Number(ny.toFixed(4))];
  });

  return { points: normalized };
}

/**
 * Strips accidental geographic coordinates, lat/lng keywords, emails, or internal IDs from
 * user-facing titles rendered onto public cards/HTML.
 */
export function sanitizePublicTitle(rawTitle: string, fallback = 'Verified Run'): string {
  const cleaned = rawTitle
    .replace(/\b[-+]?\d{1,3}\.\d{3,}\s*,?\s*[-+]?\d{1,3}\.\d{3,}\b/g, '')
    .replace(/\b(u|usr|user|g|gst|guest|sh|act|a)_[a-zA-Z0-9_-]{2,}\b/gi, '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '')
    .replace(/\b(lat|lng|latitude|longitude)\b[:=]?\s*[-+]?\d*(\.\d+)?/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Formats ISO timestamp strictly as date-only `YYYY-MM-DD` (never exposes time of day).
 */
export function formatDateOnlyIso(dateIso?: string | null): string {
  if (!dateIso) {
    return '';
  }
  const d = new Date(dateIso);
  if (Number.isNaN(d.getTime())) {
    return '';
  }
  return d.toISOString().slice(0, 10);
}

/**
 * Generates a privacy-safe public title strictly from card type and date only.
 * Never uses user-written activity titles, room names, or place names.
 */
export function buildServerPublicTitle(
  kind: 'run' | 'race',
  opts: { activityType?: string | null; dateIso?: string | null } = {},
): string {
  const typeLabel =
    kind === 'race'
      ? 'Race'
      : opts.activityType === 'walk'
        ? 'Walk'
        : opts.activityType === 'treadmill'
          ? 'Treadmill'
          : 'Run';

  const dateIso = opts.dateIso ? new Date(opts.dateIso) : null;
  if (!dateIso || Number.isNaN(dateIso.getTime())) {
    return sanitizePublicTitle(typeLabel === 'Race' ? 'Race Card' : `Verified ${typeLabel}`);
  }

  const dateShort = dateIso.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return sanitizePublicTitle(`${typeLabel} · ${dateShort}`, typeLabel);
}
