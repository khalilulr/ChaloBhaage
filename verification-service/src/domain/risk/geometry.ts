import * as crypto from 'crypto';
import { RiskConfig } from '../../common/config/risk-config.types';
import { TrackAnalysisMetrics, TrackPoint } from './types';

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const METRES_PER_DEG_LAT = 111_320;

export function haversineDistanceM(
  a: Pick<TrackPoint, 'lat' | 'lng'>,
  b: Pick<TrackPoint, 'lat' | 'lng'>,
): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function perpendicularDistanceM(
  point: Pick<TrackPoint, 'lat' | 'lng'>,
  lineStart: Pick<TrackPoint, 'lat' | 'lng'>,
  lineEnd: Pick<TrackPoint, 'lat' | 'lng'>,
): number {
  const midLatRad = ((lineStart.lat + lineEnd.lat) / 2) * DEG_TO_RAD;
  const scaleLng = METRES_PER_DEG_LAT * Math.cos(midLatRad);

  const px = (point.lng - lineStart.lng) * scaleLng;
  const py = (point.lat - lineStart.lat) * METRES_PER_DEG_LAT;
  const ex = (lineEnd.lng - lineStart.lng) * scaleLng;
  const ey = (lineEnd.lat - lineStart.lat) * METRES_PER_DEG_LAT;

  const lenSq = ex * ex + ey * ey;
  if (lenSq === 0) {
    return Math.hypot(px, py);
  }
  return Math.abs(px * ey - py * ex) / Math.sqrt(lenSq);
}

export function simplifyTrackDp(
  points: TrackPoint[],
  toleranceM: number,
  maxPoints = 500,
): TrackPoint[] {
  if (points.length <= 2) {
    return points.slice();
  }

  let kept = dpRecursive(points, toleranceM);
  let effectiveTol = toleranceM;
  while (kept.length > maxPoints && effectiveTol < 5000) {
    effectiveTol *= 1.5;
    kept = dpRecursive(kept, effectiveTol);
  }
  return kept;
}

function dpRecursive(points: TrackPoint[], toleranceM: number): TrackPoint[] {
  if (points.length <= 2) {
    return points.slice();
  }
  let maxDist = -1;
  let splitIdx = 0;
  const first = points[0];
  const last = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i++) {
    const dist = perpendicularDistanceM(points[i], first, last);
    if (dist > maxDist) {
      maxDist = dist;
      splitIdx = i;
    }
  }

  if (maxDist <= toleranceM) {
    return [first, last];
  }

  const left = dpRecursive(points.slice(0, splitIdx + 1), toleranceM);
  const right = dpRecursive(points.slice(splitIdx), toleranceM);
  return [...left.slice(0, -1), ...right];
}

export function resampleEvenlyByDistance(
  points: TrackPoint[],
  sampleCount: number,
): Array<{ lat: number; lng: number }> {
  if (points.length === 0) {
    return [];
  }
  if (points.length === 1 || sampleCount <= 1) {
    return [{ lat: points[0].lat, lng: points[0].lng }];
  }

  const cumDist: number[] = [0];
  for (let i = 1; i < points.length; i++) {
    cumDist.push(cumDist[i - 1] + haversineDistanceM(points[i - 1], points[i]));
  }
  const totalDist = cumDist[cumDist.length - 1];
  if (totalDist === 0) {
    return Array.from({ length: sampleCount }, () => ({
      lat: points[0].lat,
      lng: points[0].lng,
    }));
  }

  const out: Array<{ lat: number; lng: number }> = [];
  let segIdx = 0;

  for (let s = 0; s < sampleCount; s++) {
    const target = (totalDist * s) / (sampleCount - 1);
    while (segIdx < cumDist.length - 2 && cumDist[segIdx + 1] < target) {
      segIdx++;
    }
    const segStartDist = cumDist[segIdx];
    const segEndDist = cumDist[segIdx + 1];
    const span = segEndDist - segStartDist;
    const frac = span > 0 ? (target - segStartDist) / span : 0;
    const p0 = points[segIdx];
    const p1 = points[segIdx + 1];
    out.push({
      lat: p0.lat + (p1.lat - p0.lat) * frac,
      lng: p0.lng + (p1.lng - p0.lng) * frac,
    });
  }
  return out;
}

export interface TrackFingerprintOutput {
  hash: string;
  cells: Array<[number, number]>;
}

/**
 * Simplifies, evenly resamples to `samplePoints`, quantizes onto a grid of `gridSizeM`,
 * and hashes deterministically with SHA-256.
 */
export function computeTrackFingerprint(
  points: TrackPoint[],
  gridSizeM: number,
  samplePoints: number,
  dpToleranceM: number,
): TrackFingerprintOutput | null {
  if (points.length < 2) {
    return null;
  }
  const simplified = simplifyTrackDp(points, dpToleranceM);
  const resampled = resampleEvenlyByDistance(simplified, samplePoints);
  if (resampled.length === 0) {
    return null;
  }

  const cells: Array<[number, number]> = resampled.map((pt) => {
    const yM = pt.lat * METRES_PER_DEG_LAT;
    const xM = pt.lng * METRES_PER_DEG_LAT * Math.cos(pt.lat * DEG_TO_RAD);
    return [Math.round(yM / gridSizeM), Math.round(xM / gridSizeM)];
  });

  const serialized = cells.map(([cy, cx]) => `${cy},${cx}`).join(';');
  const hash = crypto.createHash('sha256').update(serialized).digest('hex');
  return { hash, cells };
}

/**
 * Computes fraction of resampled quantized cells within `cellTolerance` grid steps.
 */
export function fingerprintSimilarity(
  a: Array<[number, number]>,
  b: Array<[number, number]>,
  cellTolerance = 1,
): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) {
    return 0;
  }
  let closeMatches = 0;
  for (let i = 0; i < len; i++) {
    if (
      Math.abs(a[i][0] - b[i][0]) <= cellTolerance &&
      Math.abs(a[i][1] - b[i][1]) <= cellTolerance
    ) {
      closeMatches++;
    }
  }
  return closeMatches / len;
}

export function filterTrackByAccuracy(
  points: TrackPoint[],
  maxAccM: number,
): { kept: TrackPoint[]; dropped: number } {
  const kept: TrackPoint[] = [];
  let dropped = 0;
  for (const pt of points) {
    if (pt.acc !== undefined && pt.acc > maxAccM) {
      dropped++;
    } else {
      kept.push(pt);
    }
  }
  return { kept, dropped };
}

export function analyzeTrack(
  points: TrackPoint[] | null,
  fallbackDistanceM: number,
  fallbackDurationS: number,
  config: RiskConfig,
): TrackAnalysisMetrics {
  const params = config.detector_params;
  if (!points || points.length < 2) {
    const avgPace =
      fallbackDistanceM > 0 && fallbackDurationS > 0
        ? Math.round(fallbackDurationS / (fallbackDistanceM / 1000))
        : null;
    return {
      point_count: points ? points.length : 0,
      kept_point_count: points ? points.length : 0,
      dropped_points: 0,
      filtered_distance_m: fallbackDistanceM,
      avg_speed_ms:
        fallbackDurationS > 0 && fallbackDistanceM >= 0
          ? round2(fallbackDistanceM / fallbackDurationS)
          : null,
      avg_pace_s_per_km: avgPace,
      max_smoothed_speed_ms: 0,
      max_smoothed_speed_duration_s: 0,
      max_speed_jump_ms: 0,
      max_teleport_speed_ms: 0,
      max_gap_displacement_m: 0,
      has_large_gap_displacement: false,
      vehicle_window_avg_ms: null,
      vehicle_window_min_ms: null,
      vehicle_window_speed_cv: null,
      vehicle_window_count: 0,
      lateral_noise_median_m: null,
      straightness_ratio: null,
      repeat_fraction: null,
    };
  }

  const { kept, dropped } = filterTrackByAccuracy(points, params.gps_filter_max_acc_m);
  const workPts = kept.length >= 2 ? kept : points;

  let filteredDistanceM = 0;
  for (let i = 1; i < workPts.length; i++) {
    filteredDistanceM += haversineDistanceM(workPts[i - 1], workPts[i]);
  }

  const effectiveDurationS =
    fallbackDurationS > 0
      ? fallbackDurationS
      : Math.max(0, workPts[workPts.length - 1].t - workPts[0].t);
  const avgSpeedMs = effectiveDurationS > 0 ? filteredDistanceM / effectiveDurationS : null;
  const avgPace =
    filteredDistanceM > 0 && effectiveDurationS > 0
      ? Math.round(effectiveDurationS / (filteredDistanceM / 1000))
      : null;

  // High-quality subset for instantaneous speed / jump / teleport checks
  const speedPts = workPts.filter((p) => p.acc === undefined || p.acc <= params.speed_max_acc_m);
  const cleanPts = speedPts.length >= 2 ? speedPts : workPts;

  const { maxSmoothedSpeedMs, maxSmoothedSpeedDurationS } = computeSmoothedSpeedStats(
    cleanPts,
    config.max_speed_ms,
    params.speed_smooth_window_pts,
    config.gap_s,
  );

  const maxSpeedJumpMs = computeMaxSpeedJump(
    cleanPts,
    params.speed_jump_window_s,
    params.speed_jump_max_gap_s,
  );

  const { maxTeleportSpeedMs, maxGapDisplacementM, hasLargeGapDisplacement } =
    computeTeleportAndGapStats(cleanPts, config.gap_s, config.gap_s * config.vehicle.min_avg_ms);

  const vehicleStats = computeVehicleWindowStats(workPts, params.vehicle_window_s);
  const lateralNoiseMedianM = computeLateralNoiseMedian(workPts, params.min_moving_speed_ms);
  const straightnessRatio =
    filteredDistanceM > 0
      ? haversineDistanceM(workPts[0], workPts[workPts.length - 1]) / filteredDistanceM
      : null;
  const repeatFraction = computeRepeatFraction(points, params.min_duration_s);

  return {
    point_count: points.length,
    kept_point_count: kept.length,
    dropped_points: dropped,
    filtered_distance_m: Math.round(filteredDistanceM),
    avg_speed_ms: avgSpeedMs !== null ? round2(avgSpeedMs) : null,
    avg_pace_s_per_km: avgPace,
    max_smoothed_speed_ms: round2(maxSmoothedSpeedMs),
    max_smoothed_speed_duration_s: round2(maxSmoothedSpeedDurationS),
    max_speed_jump_ms: round2(maxSpeedJumpMs),
    max_teleport_speed_ms: round2(maxTeleportSpeedMs),
    max_gap_displacement_m: round2(maxGapDisplacementM),
    has_large_gap_displacement: hasLargeGapDisplacement,
    vehicle_window_avg_ms: vehicleStats.avgMs !== null ? round2(vehicleStats.avgMs) : null,
    vehicle_window_min_ms: vehicleStats.minMs !== null ? round2(vehicleStats.minMs) : null,
    vehicle_window_speed_cv:
      vehicleStats.cv !== null ? Math.round(vehicleStats.cv * 10000) / 10000 : null,
    vehicle_window_count: vehicleStats.windowCount,
    lateral_noise_median_m:
      lateralNoiseMedianM !== null ? Math.round(lateralNoiseMedianM * 1000) / 1000 : null,
    straightness_ratio:
      straightnessRatio !== null ? Math.round(straightnessRatio * 10000) / 10000 : null,
    repeat_fraction: repeatFraction !== null ? Math.round(repeatFraction * 10000) / 10000 : null,
  };
}

function computeSmoothedSpeedStats(
  pts: TrackPoint[],
  thresholdMs: number,
  smoothWindowPts: number,
  gapS: number,
): { maxSmoothedSpeedMs: number; maxSmoothedSpeedDurationS: number } {
  const segs: Array<{ dist: number; dt: number; speed: number }> = [];
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    if (dt <= 0) continue;
    const dist = haversineDistanceM(pts[i - 1], pts[i]);
    segs.push({ dist, dt, speed: dist / dt });
  }
  if (segs.length === 0) {
    return { maxSmoothedSpeedMs: 0, maxSmoothedSpeedDurationS: 0 };
  }

  const half = Math.floor(Math.max(1, smoothWindowPts) / 2);
  let maxSmoothed = 0;
  let currentRunS = 0;
  let maxRunS = 0;

  for (let i = 0; i < segs.length; i++) {
    // Do not smooth across long pauses
    if (segs[i].dt > gapS) {
      currentRunS = 0;
      continue;
    }
    let sumDist = 0;
    let sumDt = 0;
    const start = Math.max(0, i - half);
    const end = Math.min(segs.length - 1, i + half);
    for (let j = start; j <= end; j++) {
      if (segs[j].dt <= gapS) {
        sumDist += segs[j].dist;
        sumDt += segs[j].dt;
      }
    }
    const smoothed = sumDt > 0 ? sumDist / sumDt : 0;
    if (smoothed > maxSmoothed) {
      maxSmoothed = smoothed;
    }
    if (smoothed > thresholdMs) {
      currentRunS += segs[i].dt;
      if (currentRunS > maxRunS) {
        maxRunS = currentRunS;
      }
    } else {
      currentRunS = 0;
    }
  }

  return { maxSmoothedSpeedMs: maxSmoothed, maxSmoothedSpeedDurationS: maxRunS };
}

function computeMaxSpeedJump(pts: TrackPoint[], windowS: number, maxGapS: number): number {
  if (pts.length < 3 || windowS <= 0) {
    return 0;
  }
  const buckets: Array<{ startT: number; endT: number; speedMs: number }> = [];
  let bStartIdx = 0;
  let bDist = 0;

  for (let i = 1; i < pts.length; i++) {
    const segDt = pts[i].t - pts[i - 1].t;
    if (segDt <= 0) continue;

    // Reset across pause gaps
    if (segDt > maxGapS) {
      bStartIdx = i;
      bDist = 0;
      continue;
    }

    bDist += haversineDistanceM(pts[i - 1], pts[i]);
    const bSpan = pts[i].t - pts[bStartIdx].t;
    if (bSpan >= windowS) {
      buckets.push({
        startT: pts[bStartIdx].t,
        endT: pts[i].t,
        speedMs: bDist / bSpan,
      });
      bStartIdx = i;
      bDist = 0;
    }
  }

  let maxDelta = 0;
  for (let i = 1; i < buckets.length; i++) {
    const gap = buckets[i].startT - buckets[i - 1].endT;
    if (gap <= maxGapS) {
      const delta = Math.abs(buckets[i].speedMs - buckets[i - 1].speedMs);
      if (delta > maxDelta) {
        maxDelta = delta;
      }
    }
  }
  return maxDelta;
}

function computeTeleportAndGapStats(
  pts: TrackPoint[],
  gapS: number,
  maxAllowedGapDisplacementM: number,
): {
  maxTeleportSpeedMs: number;
  maxGapDisplacementM: number;
  hasLargeGapDisplacement: boolean;
} {
  let maxTeleportSpeedMs = 0;
  let maxGapDisplacementM = 0;
  let hasLargeGapDisplacement = false;

  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    if (dt <= 0) continue;
    const dist = haversineDistanceM(pts[i - 1], pts[i]);
    const speed = dist / dt;
    if (speed > maxTeleportSpeedMs) {
      maxTeleportSpeedMs = speed;
    }
    if (dt > gapS) {
      if (dist > maxGapDisplacementM) {
        maxGapDisplacementM = dist;
      }
      if (dist > maxAllowedGapDisplacementM) {
        hasLargeGapDisplacement = true;
      }
    }
  }

  return { maxTeleportSpeedMs, maxGapDisplacementM, hasLargeGapDisplacement };
}

function computeVehicleWindowStats(
  pts: TrackPoint[],
  windowS: number,
): {
  avgMs: number | null;
  minMs: number | null;
  cv: number | null;
  windowCount: number;
} {
  if (pts.length < 3 || windowS <= 0) {
    return { avgMs: null, minMs: null, cv: null, windowCount: 0 };
  }

  // Build prefix cumulative distances & two-pointer sliding >= windowS spans
  // so window multiset is O(n) and invariant under track reversal on uniform intervals.
  const cumDist: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    cumDist.push(cumDist[i - 1] + haversineDistanceM(pts[i - 1], pts[i]));
  }

  const windowSpeeds: number[] = [];
  let right = 0;
  for (let left = 0; left < pts.length - 1; left++) {
    if (right < left + 1) right = left + 1;
    while (right < pts.length && pts[right].t - pts[left].t < windowS) {
      right++;
    }
    if (right >= pts.length) break;
    const span = pts[right].t - pts[left].t;
    if (span > 0) {
      windowSpeeds.push((cumDist[right] - cumDist[left]) / span);
    }
  }

  if (windowSpeeds.length < 2) {
    return { avgMs: null, minMs: null, cv: null, windowCount: windowSpeeds.length };
  }

  const mean = windowSpeeds.reduce((s, v) => s + v, 0) / windowSpeeds.length;
  const minMs = Math.min(...windowSpeeds);
  const variance =
    windowSpeeds.reduce((s, v) => s + (v - mean) * (v - mean), 0) / windowSpeeds.length;
  const cv = mean > 0 ? Math.sqrt(variance) / mean : null;

  return {
    avgMs: mean,
    minMs,
    cv,
    windowCount: windowSpeeds.length,
  };
}

function computeLateralNoiseMedian(pts: TrackPoint[], minMovingSpeedMs: number): number | null {
  if (pts.length < 3) {
    return null;
  }
  const devs: number[] = [];
  for (let i = 1; i < pts.length - 1; i++) {
    const dt = pts[i + 1].t - pts[i - 1].t;
    if (dt <= 0) continue;
    const chord = haversineDistanceM(pts[i - 1], pts[i + 1]);
    if (chord <= 0 || chord / dt < minMovingSpeedMs) {
      continue;
    }
    devs.push(perpendicularDistanceM(pts[i], pts[i - 1], pts[i + 1]));
  }
  if (devs.length < 3) {
    return null;
  }
  devs.sort((a, b) => a - b);
  const mid = Math.floor(devs.length / 2);
  return devs.length % 2 === 1 ? devs[mid] : (devs[mid - 1] + devs[mid]) / 2;
}

function computeRepeatFraction(pts: TrackPoint[], stationaryMinDurationS: number): number | null {
  if (pts.length < 2) {
    return null;
  }

  let repeatCount = 0;
  let consideredTransitions = 0;
  let runStartIdx: number | null = null;
  let identicalRunTransitions = 0;

  const flushRun = (endIdx: number) => {
    if (runStartIdx === null || identicalRunTransitions === 0) {
      runStartIdx = null;
      identicalRunTransitions = 0;
      return;
    }
    const spanS = pts[endIdx].t - pts[runStartIdx].t;
    if (spanS >= stationaryMinDurationS) {
      // Clearly stationary pause block -> exclude from both numerator and denominator
    } else {
      repeatCount += identicalRunTransitions;
      consideredTransitions += identicalRunTransitions;
    }
    runStartIdx = null;
    identicalRunTransitions = 0;
  };

  for (let i = 1; i < pts.length; i++) {
    const isSameCoord = pts[i].lat === pts[i - 1].lat && pts[i].lng === pts[i - 1].lng;
    if (isSameCoord) {
      if (runStartIdx === null) {
        runStartIdx = i - 1;
      }
      identicalRunTransitions++;
    } else {
      flushRun(i - 1);
      consideredTransitions++;
    }
  }
  flushRun(pts.length - 1);

  if (consideredTransitions === 0) {
    return pts.length > 1 && repeatCount > 0 ? 1 : 0;
  }
  return repeatCount / consideredTransitions;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
