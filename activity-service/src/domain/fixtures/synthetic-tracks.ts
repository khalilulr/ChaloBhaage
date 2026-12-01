import { TrackPoint } from '../types';

const METRES_PER_DEG_LAT = 111_320;
const BASE_LAT = 12.9762; // Cubbon Park, Bengaluru
const BASE_LNG = 77.5929;
const BASE_EPOCH_S = 1_700_000_000;

function metresToDegLat(m: number): number {
  return m / METRES_PER_DEG_LAT;
}

function metresToDegLng(m: number, lat: number): number {
  return m / (METRES_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180));
}

/**
 * 1. Steady run (~5:00/km = 3.333 m/s) with mild rolling elevation.
 */
export function generateSteadyRun(distanceM = 5_200, paceSPerKm = 300, stepS = 5): TrackPoint[] {
  const speedMps = 1000 / paceSPerKm;
  const totalS = Math.round(distanceM / speedMps);
  const count = Math.max(2, Math.floor(totalS / stepS) + 1);
  const points: TrackPoint[] = [];

  for (let i = 0; i < count; i++) {
    const tOffset = i === count - 1 ? totalS : i * stepS;
    const dist = tOffset * speedMps;
    points.push({
      lat: BASE_LAT + metresToDegLat(dist),
      lng: BASE_LNG + metresToDegLng(Math.sin(dist / 300) * 15, BASE_LAT),
      t: BASE_EPOCH_S + tOffset,
      acc: 5,
      alt: 920 + Math.sin(dist / 400) * 12,
    });
  }

  return points;
}

/**
 * 2. Interval run: alternates fast efforts (3:45/km) and slow recoveries (6:30/km).
 */
export function generateIntervalRun(intervals = 4): TrackPoint[] {
  const points: TrackPoint[] = [];
  let lat = BASE_LAT;
  let t = BASE_EPOCH_S;
  points.push({ lat, lng: BASE_LNG, t, acc: 5, alt: 910 });

  for (let rep = 0; rep < intervals; rep++) {
    // 240 s fast @ 4.444 m/s (~1.06 km per rep)
    for (let s = 1; s <= 48; s++) {
      t += 5;
      lat += metresToDegLat(4.444 * 5);
      points.push({ lat, lng: BASE_LNG, t, acc: 4, alt: 910 + rep * 2 });
    }
    // 120 s recovery @ 2.564 m/s (~308 m)
    for (let s = 1; s <= 24; s++) {
      t += 5;
      lat += metresToDegLat(2.564 * 5);
      points.push({ lat, lng: BASE_LNG, t, acc: 6, alt: 910 + rep * 2 });
    }
  }

  return points;
}

/**
 * 3. Stop-and-go: running segments interrupted by stationary pauses (duplicate coordinates).
 */
export function generateStopAndGo(): TrackPoint[] {
  const points: TrackPoint[] = [];
  let lat = BASE_LAT;
  let t = BASE_EPOCH_S;
  points.push({ lat, lng: BASE_LNG, t, acc: 5, alt: 900 });

  for (let block = 0; block < 3; block++) {
    // Move 800 m in 240 s
    for (let i = 0; i < 48; i++) {
      t += 5;
      lat += metresToDegLat(800 / 48);
      points.push({ lat, lng: BASE_LNG, t, acc: 5, alt: 900 });
    }
    // Pause for 60 s (identical lat/lng while time advances)
    for (let p = 0; p < 12; p++) {
      t += 5;
      points.push({ lat, lng: BASE_LNG, t, acc: 5, alt: 900 });
    }
  }

  return points;
}

/**
 * 4. GPS jitter: accurate base path mixed with high-accuracy-error spikes (`acc > 50`).
 */
export function generateGpsJitter(count = 60): TrackPoint[] {
  const points: TrackPoint[] = [];
  for (let i = 0; i < count; i++) {
    const baseLat = BASE_LAT + metresToDegLat(i * 15);
    const isJitterSpike = i % 5 === 2;
    points.push({
      lat: isJitterSpike ? baseLat + metresToDegLat(250) : baseLat,
      lng: isJitterSpike ? BASE_LNG + metresToDegLng(300, BASE_LAT) : BASE_LNG,
      t: BASE_EPOCH_S + i * 5,
      acc: isJitterSpike ? 85 : 6,
      alt: 905,
    });
  }
  return points;
}

/**
 * 5. Long gap: two normal segments separated by a 600-second GPS dropout.
 */
export function generateLongGap(gapSeconds = 600): TrackPoint[] {
  const points: TrackPoint[] = [];
  let t = BASE_EPOCH_S;
  let lat = BASE_LAT;

  for (let i = 0; i < 20; i++) {
    points.push({ lat, lng: BASE_LNG, t, acc: 6, alt: 900 });
    t += 5;
    lat += metresToDegLat(15);
  }

  // Tunnel / long gap
  t += gapSeconds;
  lat += metresToDegLat(150);

  for (let i = 0; i < 20; i++) {
    points.push({ lat, lng: BASE_LNG, t, acc: 6, alt: 902 });
    t += 5;
    lat += metresToDegLat(15);
  }

  return points;
}

/**
 * 6. Teleport jump: impossible 50 km jump within 2 seconds.
 */
export function generateTeleportJump(): TrackPoint[] {
  const points: TrackPoint[] = [];
  let t = BASE_EPOCH_S;
  let lat = BASE_LAT;

  for (let i = 0; i < 10; i++) {
    points.push({ lat, lng: BASE_LNG, t, acc: 5 });
    t += 5;
    lat += metresToDegLat(15);
  }

  // 50 km jump in 2 seconds
  t += 2;
  lat += metresToDegLat(50_000);
  points.push({ lat, lng: BASE_LNG, t, acc: 5 });

  for (let i = 0; i < 10; i++) {
    t += 5;
    lat += metresToDegLat(15);
    points.push({ lat, lng: BASE_LNG, t, acc: 5 });
  }

  return points;
}

/**
 * 7. Constant-speed vehicle (~60 km/h = 16.67 m/s).
 */
export function generateConstantSpeedVehicle(durationS = 180, speedMps = 16.67): TrackPoint[] {
  const points: TrackPoint[] = [];
  const stepS = 5;
  const count = Math.floor(durationS / stepS) + 1;

  for (let i = 0; i < count; i++) {
    const elapsed = i * stepS;
    points.push({
      lat: BASE_LAT + metresToDegLat(elapsed * speedMps),
      lng: BASE_LNG,
      t: BASE_EPOCH_S + elapsed,
      acc: 4,
      alt: 900,
    });
  }

  return points;
}

/**
 * 8. Perfectly straight line (colinear along constant longitude).
 */
export function generatePerfectlyStraightLine(pointCount = 100, stepMetres = 20): TrackPoint[] {
  const points: TrackPoint[] = [];
  for (let i = 0; i < pointCount; i++) {
    points.push({
      lat: BASE_LAT + metresToDegLat(i * stepMetres),
      lng: BASE_LNG,
      t: BASE_EPOCH_S + i * 5,
      acc: 5,
      alt: 900,
    });
  }
  return points;
}
