import { monitorEventLoopDelay, performance } from 'perf_hooks';
import { computeTrackDistance } from '../src/domain/geo/distance';
import { computeElevationGain } from '../src/domain/geo/elevation';
import { computeAvgPace } from '../src/domain/metrics/pace';
import { computeSplits } from '../src/domain/metrics/splits';
import { douglasPeucker } from '../src/domain/polyline/douglas-peucker';
import { encodePolyline } from '../src/domain/polyline/encoder';
import { TrackPoint } from '../src/domain/types';
import { validateTrack } from '../src/domain/validation/track-validator';
import { encodeTrack } from '../src/modules/tracks/track-codec';

function makeTrack(pointCount: number): TrackPoint[] {
  const points: TrackPoint[] = new Array(pointCount);
  const baseLat = 12.9762;
  const baseLng = 77.5929;
  const stepLat = 1.2 / 111_320; // ~1.2 m/s (kept well under 250 km even at 100k points)
  for (let i = 0; i < pointCount; i++) {
    points[i] = {
      lat: baseLat + i * stepLat,
      lng: baseLng + Math.sin(i / 25) * 0.0002,
      t: i,
      acc: i % 20 === 0 ? 60 : 6,
      alt: 900 + Math.sin(i / 80) * 15,
    };
  }
  return points;
}

async function measureSyncPhase(fn: () => void): Promise<{ durationMs: number; loopLagMs: number }> {
  const hist = monitorEventLoopDelay({ resolution: 5 });
  hist.enable();
  let timerScheduledAt = 0;
  let timerLagMs = 0;

  await new Promise<void>((resolve) => {
    timerScheduledAt = performance.now();
    setImmediate(() => {
      timerLagMs = performance.now() - timerScheduledAt;
      resolve();
    });
  });

  const start = performance.now();
  timerScheduledAt = performance.now();
  const timerPromise = new Promise<void>((resolve) => {
    setTimeout(() => {
      timerLagMs = performance.now() - timerScheduledAt;
      resolve();
    }, 0);
  });

  fn();
  const durationMs = performance.now() - start;
  await timerPromise;
  hist.disable();

  const histMaxMs = hist.max / 1e6;
  return {
    durationMs,
    loopLagMs: Math.max(timerLagMs, Number.isFinite(histMaxMs) ? histMaxMs : 0),
  };
}

async function benchSize(pointCount: number): Promise<void> {
  const rawTrack = makeTrack(pointCount);
  const timings: Record<string, number> = {};

  const { durationMs: syncCpuMs, loopLagMs } = await measureSyncPhase(() => {
    let t0 = performance.now();
    const validated = validateTrack(rawTrack);
    timings.validateTrack = performance.now() - t0;

    t0 = performance.now();
    const dist = computeTrackDistance(validated);
    timings.computeTrackDistance = performance.now() - t0;

    t0 = performance.now();
    computeElevationGain(validated);
    timings.computeElevationGain = performance.now() - t0;

    t0 = performance.now();
    computeAvgPace(pointCount, dist.computed_distance_m);
    computeSplits(validated);
    timings.splitsAndPace = performance.now() - t0;

    t0 = performance.now();
    const simplified = douglasPeucker(dist.kept_points);
    encodePolyline(simplified);
    timings.douglasPeuckerAndPolyline = performance.now() - t0;
  });

  const tGzip = performance.now();
  const rawBytes = Buffer.byteLength(JSON.stringify(rawTrack), 'utf-8');
  const encoded = await encodeTrack(rawTrack);
  timings.encodeTrackGzipAsync = performance.now() - tGzip;

  console.log(`\n=== Benchmark: ${pointCount.toLocaleString()} points ===`);
  for (const [phase, ms] of Object.entries(timings)) {
    console.log(`  ${phase.padEnd(28)}: ${ms.toFixed(2)} ms`);
  }
  console.log(`  ${'Sync CPU total'.padEnd(28)}: ${syncCpuMs.toFixed(2)} ms`);
  console.log(`  ${'Max event loop lag'.padEnd(28)}: ${loopLagMs.toFixed(2)} ms`);
  console.log(
    `  ${'Raw / gzip bytes'.padEnd(28)}: ${rawBytes.toLocaleString()} / ${encoded.bytes.toLocaleString()}`,
  );
  if (syncCpuMs > 50 || loopLagMs > 50) {
    console.log(
      '  Recommendation: Event loop block exceeds 50 ms — offload 100k-point processing to worker_threads.',
    );
  }
}

async function main(): Promise<void> {
  // Warm up V8 JIT cleanly before timing
  await benchSize(1_800);
  await benchSize(1_800);
  await benchSize(100_000);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
