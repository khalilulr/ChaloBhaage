import * as fs from 'fs';
import * as path from 'path';
import { RiskConfig } from '../../common/config/risk-config.types';
import { computeTrackFingerprint, haversineDistanceM } from './geometry';
import { RiskEngine } from './risk-engine';
import { ActivityType, RiskEvaluationInput, RiskLevel, RiskSignal, TrackPoint } from './types';

export interface EvaluationScenario {
  name: string;
  source: 'synthetic' | 'gpx';
  expectedLabel: 'honest' | 'cheat';
  expectedMinLevel: RiskLevel;
  input: RiskEvaluationInput;
}

export interface ConfusionMatrix {
  honest: Record<RiskLevel, number>;
  cheat: Record<RiskLevel, number>;
}

export interface EvaluationMiss {
  name: string;
  expectedLabel: 'honest' | 'cheat';
  actualLevel: RiskLevel;
  riskScore: number;
  signals: RiskSignal[];
}

export interface EvaluationReport {
  totalScenarios: number;
  honestCount: number;
  cheatCount: number;
  realGpxCount: number;
  matrix: ConfusionMatrix;
  falsePositiveRatePct: number;
  honestHighRatePct: number;
  detectionRatePct: number;
  misses: EvaluationMiss[];
  targetsPassed: boolean;
  warning: string | null;
}

// Deterministic pseudo-random helper (LCG) so tracks are reproducible without Math.random variability
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function buildCurvedLoopTrack(opts: {
  points: number;
  stepS: number;
  speedFn: (i: number) => number;
  noiseM?: number;
  accFn?: (i: number) => number | undefined;
  gapAtIndex?: number;
  gapSeconds?: number;
  gapDriftM?: number;
  turnRateRadPerPt?: number;
  seed?: number;
}): TrackPoint[] {
  const rng = createRng(opts.seed ?? 42);
  const pts: TrackPoint[] = [];
  let lat = 12.9716;
  let lng = 77.5946;
  let t = 0;
  let heading = 0.4;
  const turn = opts.turnRateRadPerPt ?? 0.025;
  const noiseM = opts.noiseM ?? 1.8;

  for (let i = 0; i < opts.points; i++) {
    const acc = opts.accFn ? opts.accFn(i) : 6;
    if (i > 0) {
      if (opts.gapAtIndex !== undefined && i === opts.gapAtIndex) {
        t += opts.gapSeconds ?? 180;
        const driftM = opts.gapDriftM ?? 8;
        lat += (driftM / 111_320) * Math.cos(heading);
        lng += (driftM / (111_320 * Math.cos((lat * Math.PI) / 180))) * Math.sin(heading);
      } else {
        const v = opts.speedFn(i);
        const stepDist = v * opts.stepS;
        t += opts.stepS;
        heading += turn;
        const perpNoise = (rng() - 0.5) * 2 * noiseM;
        const dx = stepDist * Math.sin(heading) + perpNoise * Math.cos(heading);
        const dy = stepDist * Math.cos(heading) - perpNoise * Math.sin(heading);
        lat += dy / 111_320;
        lng += dx / (111_320 * Math.cos((lat * Math.PI) / 180));
      }
    }
    pts.push({
      lat: Math.round(lat * 1e6) / 1e6,
      lng: Math.round(lng * 1e6) / 1e6,
      t,
      ...(acc !== undefined ? { acc } : {}),
    });
  }
  return pts;
}

function trackTotalDistM(pts: TrackPoint[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].acc !== undefined && pts[i].acc! > 50) continue;
    sum += haversineDistanceM(pts[i - 1], pts[i]);
  }
  return Math.round(sum);
}

function makeScenarioFromTrack(params: {
  name: string;
  label: 'honest' | 'cheat';
  minLevel: RiskLevel;
  type: ActivityType;
  pts: TrackPoint[] | null;
  distanceOverrideM?: number;
  durationOverrideS?: number;
  steps?: number | null;
  source?: string | null;
  mockLocation?: boolean;
  reportedDistanceM?: number | null;
  extra?: Partial<RiskEvaluationInput>;
}): EvaluationScenario {
  const start = new Date('2026-12-01T06:00:00.000Z');
  const durS =
    params.durationOverrideS ??
    (params.pts && params.pts.length >= 2
      ? Math.max(1, params.pts[params.pts.length - 1].t - params.pts[0].t)
      : 1800);
  const distM = params.distanceOverrideM ?? (params.pts ? trackTotalDistM(params.pts) : 5000);
  const end = new Date(start.getTime() + durS * 1000);

  return {
    name: params.name,
    source: 'synthetic',
    expectedLabel: params.label,
    expectedMinLevel: params.minLevel,
    input: {
      activity: {
        activity_id: `a_eval_${params.name}`,
        owner_id: 'u_eval_runner',
        owner_type: 'user',
        activity_type: params.type,
        started_at: start.toISOString(),
        ended_at: end.toISOString(),
        duration_s: durS,
        distance_m: distM,
        reported_distance_m: params.reportedDistanceM ?? distM,
        steps: params.steps ?? null,
        source: params.source ?? null,
        room_id: null,
        device: {
          model: 'Pixel 8',
          app_version: '1.4.0',
          mock_location: params.mockLocation ?? false,
        },
        track_available: Boolean(params.pts),
      },
      track: params.pts,
      totalUserActivities: 10,
      ...(params.extra ?? {}),
    },
  };
}

export function buildSyntheticScenarios(config: RiskConfig): EvaluationScenario[] {
  const honestSteady5k = buildCurvedLoopTrack({
    points: 300,
    stepS: 5,
    speedFn: (i) => 3.3 + Math.sin(i / 15) * 0.25,
    noiseM: 2.0,
    seed: 101,
  });

  const honestSteady10k = buildCurvedLoopTrack({
    points: 600,
    stepS: 5,
    speedFn: (i) => 3.4 + Math.cos(i / 25) * 0.2,
    noiseM: 2.2,
    seed: 102,
  });

  const honestSteady3k = buildCurvedLoopTrack({
    points: 200,
    stepS: 5,
    speedFn: (i) => 3.0 + Math.sin(i / 12) * 0.2,
    noiseM: 1.9,
    seed: 103,
  });

  // Gradual fartlek / intervals (accelerates over 20-30s, never > max_accel_ms2 in 5s)
  const honestIntervals = buildCurvedLoopTrack({
    points: 360,
    stepS: 5,
    speedFn: (i) => 3.2 + Math.sin((i * Math.PI) / 18) * 1.1,
    noiseM: 2.0,
    seed: 104,
  });

  // Stop-and-go city run: slows smoothly to <0.4 m/s every ~75s, resumes gradually
  const honestStopAndGo = buildCurvedLoopTrack({
    points: 320,
    stepS: 5,
    speedFn: (i) => {
      const mod = i % 20;
      if (mod >= 9 && mod <= 11) return 0.2;
      if (mod === 8 || mod === 12) return 1.6;
      return 3.1;
    },
    noiseM: 2.2,
    seed: 105,
  });

  // High GPS jitter run
  const honestJitter = buildCurvedLoopTrack({
    points: 260,
    stepS: 5,
    speedFn: () => 3.2,
    noiseM: 3.8,
    seed: 106,
  });

  // Urban canyon: short burst of acc = 50 m points (within gps_filter_max_acc_m, above speed_max_acc_m)
  const honestUrbanCanyon = buildCurvedLoopTrack({
    points: 240,
    stepS: 5,
    speedFn: (i) => (i >= 80 && i <= 88 ? 4.5 : 3.2),
    noiseM: 2.1,
    accFn: (i) => (i >= 80 && i <= 88 ? 50 : 7),
    seed: 107,
  });

  // Long pause (> 120s gap) resuming 10 m away
  const honestLongPause = buildCurvedLoopTrack({
    points: 220,
    stepS: 5,
    speedFn: () => 3.1,
    noiseM: 1.9,
    gapAtIndex: 110,
    gapSeconds: 200,
    gapDriftM: 10,
    seed: 108,
  });

  const honestWalk = buildCurvedLoopTrack({
    points: 240,
    stepS: 5,
    speedFn: (i) => 1.45 + Math.sin(i / 20) * 0.1,
    noiseM: 1.7,
    seed: 109,
  });

  const honestSteadyFp = computeTrackFingerprint(
    honestSteady5k,
    config.detector_params.fingerprint_grid_m,
    config.detector_params.fingerprint_sample_points,
    config.detector_params.fingerprint_dp_tolerance_m,
  );

  // Cheats
  // 1. Car / auto-rickshaw constant ~8.5 m/s over 5 km
  const cheatVehicleCar = buildCurvedLoopTrack({
    points: 130,
    stepS: 5,
    speedFn: () => 8.5,
    noiseM: 1.5,
    seed: 201,
  });

  // 2. Bicycle ~6.2 m/s constant over ~4.3 km
  const cheatBicycle = buildCurvedLoopTrack({
    points: 140,
    stepS: 5,
    speedFn: () => 6.2,
    noiseM: 1.4,
    seed: 202,
  });

  // 3. Straight-line spoof: 0 turn, ~0 lateral noise over 4 km
  const cheatStraightSpoof = buildCurvedLoopTrack({
    points: 200,
    stepS: 5,
    speedFn: () => 3.5,
    noiseM: 0.01,
    turnRateRadPerPt: 0,
    seed: 203,
  });

  // 4. Teleport: 1500m hop in 5s
  const cheatTeleport = buildCurvedLoopTrack({
    points: 120,
    stepS: 5,
    speedFn: (i) => (i === 60 ? 300 : 3.2),
    noiseM: 1.9,
    seed: 204,
  });

  // 5. Repeated points cheat: freezes coordinates for 65% of points in short blocks (< min_duration_s)
  const cheatRepeatedPts = honestSteady5k.slice(0, 140).map((pt, idx) => {
    if (idx > 10 && idx < 110 && idx % 3 !== 0) {
      const base = honestSteady5k[Math.floor(idx / 3) * 3];
      return { ...pt, lat: base.lat, lng: base.lng };
    }
    return pt;
  });

  // 6. Impossible pace: 5 km completed at ~120 s/km (8.33 m/s)
  const cheatImpossiblePace = buildCurvedLoopTrack({
    points: 120,
    stepS: 5,
    speedFn: () => 8.4,
    noiseM: 2.0,
    seed: 205,
  });

  return [
    // Honest scenarios
    makeScenarioFromTrack({
      name: 'honest_steady_5k',
      label: 'honest',
      minLevel: 'low',
      type: 'run',
      pts: honestSteady5k,
      steps: 4250,
    }),
    makeScenarioFromTrack({
      name: 'honest_steady_10k',
      label: 'honest',
      minLevel: 'low',
      type: 'run',
      pts: honestSteady10k,
      steps: 8600,
    }),
    makeScenarioFromTrack({
      name: 'honest_steady_3k',
      label: 'honest',
      minLevel: 'low',
      type: 'run',
      pts: honestSteady3k,
      steps: 2600,
    }),
    makeScenarioFromTrack({
      name: 'honest_intervals',
      label: 'honest',
      minLevel: 'low',
      type: 'run',
      pts: honestIntervals,
      steps: 5100,
    }),
    makeScenarioFromTrack({
      name: 'honest_stop_and_go',
      label: 'honest',
      minLevel: 'low',
      type: 'run',
      pts: honestStopAndGo,
      steps: 3800,
    }),
    makeScenarioFromTrack({
      name: 'honest_gps_jitter',
      label: 'honest',
      minLevel: 'low',
      type: 'run',
      pts: honestJitter,
      steps: 3550,
    }),
    makeScenarioFromTrack({
      name: 'honest_urban_canyon_50m',
      label: 'honest',
      minLevel: 'low',
      type: 'run',
      pts: honestUrbanCanyon,
      steps: 3350,
    }),
    makeScenarioFromTrack({
      name: 'honest_long_pause',
      label: 'honest',
      minLevel: 'low',
      type: 'run',
      pts: honestLongPause,
      durationOverrideS: 1095,
      steps: 2950,
    }),
    makeScenarioFromTrack({
      name: 'honest_walk',
      label: 'honest',
      minLevel: 'low',
      type: 'walk',
      pts: honestWalk,
      steps: 2250,
    }),
    makeScenarioFromTrack({
      name: 'honest_treadmill_watch',
      label: 'honest',
      minLevel: 'low',
      type: 'treadmill',
      pts: null,
      distanceOverrideM: 5000,
      durationOverrideS: 1800,
      steps: 4600,
      source: 'watch',
    }),

    // Cheat scenarios
    makeScenarioFromTrack({
      name: 'cheat_vehicle_constant_speed',
      label: 'cheat',
      minLevel: 'medium',
      type: 'run',
      pts: cheatVehicleCar,
    }),
    makeScenarioFromTrack({
      name: 'cheat_bicycle',
      label: 'cheat',
      minLevel: 'medium',
      type: 'run',
      pts: cheatBicycle,
    }),
    makeScenarioFromTrack({
      name: 'cheat_straight_line_spoof',
      label: 'cheat',
      minLevel: 'medium',
      type: 'run',
      pts: cheatStraightSpoof,
    }),
    makeScenarioFromTrack({
      name: 'cheat_teleport',
      label: 'cheat',
      minLevel: 'medium',
      type: 'run',
      pts: cheatTeleport,
    }),
    makeScenarioFromTrack({
      name: 'cheat_repeated_points',
      label: 'cheat',
      minLevel: 'medium',
      type: 'run',
      pts: cheatRepeatedPts,
    }),
    makeScenarioFromTrack({
      name: 'cheat_impossible_pace',
      label: 'cheat',
      minLevel: 'high',
      type: 'run',
      pts: cheatImpossiblePace,
    }),
    makeScenarioFromTrack({
      name: 'cheat_mock_location_flag',
      label: 'cheat',
      minLevel: 'medium',
      type: 'run',
      pts: honestSteady5k,
      mockLocation: true,
    }),
    makeScenarioFromTrack({
      name: 'cheat_duplicate_track',
      label: 'cheat',
      minLevel: 'medium',
      type: 'run',
      pts: honestSteady5k,
      extra: {
        matchingTrackFingerprints: honestSteadyFp
          ? [{ activity_id: 'a_other_user_run', owner_id: 'u_other' }]
          : [],
      },
    }),
    makeScenarioFromTrack({
      name: 'cheat_overlapping_activity',
      label: 'cheat',
      minLevel: 'medium',
      type: 'run',
      pts: honestSteady5k,
      extra: {
        recentAssessments: [
          {
            id: 'as_prior_overlap',
            activity_id: 'a_prior_overlap',
            owner_id: 'u_eval_runner',
            activity_type: 'run',
            started_at: '2026-12-01T06:05:00.000Z',
            ended_at: '2026-12-01T06:25:00.000Z',
            distance_m: 4000,
            duration_s: 1200,
            avg_pace_s_per_km: 300,
            track_fingerprint: null,
            final_outcome: 'cleared',
            verdict: 'verified',
          },
        ],
      },
    }),
  ];
}

function parseSimpleGpx(xml: string): TrackPoint[] {
  const points: TrackPoint[] = [];
  const trkptRegex = /<trkpt\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/trkpt>)/gi;
  let baseMs: number | null = null;
  let idx = 0;

  let match: RegExpExecArray | null;
  while ((match = trkptRegex.exec(xml)) !== null) {
    const attrs = match[1];
    const body = match[2] ?? '';
    const latMatch = /lat=["']([^"']+)["']/i.exec(attrs);
    const lonMatch = /lon=["']([^"']+)["']/i.exec(attrs);
    if (!latMatch || !lonMatch) continue;
    const lat = Number(latMatch[1]);
    const lng = Number(lonMatch[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const timeMatch = /<time>([^<]+)<\/time>/i.exec(body);
    let t = idx;
    if (timeMatch) {
      const ms = Date.parse(timeMatch[1]);
      if (Number.isFinite(ms)) {
        if (baseMs === null) baseMs = ms;
        t = Math.max(0, Math.round((ms - baseMs) / 1000));
      }
    }
    const eleMatch = /<ele>([^<]+)<\/ele>/i.exec(body);
    points.push({
      lat,
      lng,
      t,
      ...(eleMatch && Number.isFinite(Number(eleMatch[1])) ? { alt: Number(eleMatch[1]) } : {}),
    });
    idx++;
  }
  return points;
}

export function loadRealGpxScenarios(fixturesRoot: string): EvaluationScenario[] {
  const scenarios: EvaluationScenario[] = [];
  for (const [subDir, defaultLabel] of [
    ['honest', 'honest'],
    ['cheats', 'cheat'],
  ] as const) {
    const dir = path.join(fixturesRoot, subDir);
    if (!fs.existsSync(dir)) continue;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.gpx'))
      .sort();

    for (const file of files) {
      const base = file.slice(0, -4);
      const xml = fs.readFileSync(path.join(dir, file), 'utf-8');
      const pts = parseSimpleGpx(xml);
      const sidecarPath = path.join(dir, `${base}.json`);
      const sidecar = fs.existsSync(sidecarPath)
        ? (JSON.parse(fs.readFileSync(sidecarPath, 'utf-8')) as Record<string, unknown>)
        : {};
      const label = sidecar.expected_label === 'cheat' ? 'cheat' : defaultLabel;
      const minLevel: RiskLevel =
        (sidecar.expected_min_level as RiskLevel | undefined) ??
        (label === 'cheat' ? 'medium' : 'low');
      const actType = (sidecar.activity_type as ActivityType | undefined) ?? 'run';

      scenarios.push({
        ...makeScenarioFromTrack({
          name: `gpx_${subDir}_${base}`,
          label,
          minLevel,
          type: actType,
          pts,
          steps: typeof sidecar.steps === 'number' ? sidecar.steps : null,
          mockLocation: Boolean(sidecar.mock_location),
        }),
        source: 'gpx',
      });
    }
  }
  return scenarios;
}

function levelRank(l: RiskLevel): number {
  return l === 'low' ? 0 : l === 'medium' ? 1 : 2;
}

export function runEvaluationHarness(
  config: RiskConfig,
  fixturesRoot: string = path.resolve(process.cwd(), 'test/fixtures'),
): EvaluationReport {
  const realScenarios = loadRealGpxScenarios(fixturesRoot);
  const warning =
    realScenarios.length === 0
      ? `[WARN] No real GPX fixtures found in ${fixturesRoot}; running evaluation on synthetic honest and cheat fixtures only.`
      : null;

  const scenarios = [...buildSyntheticScenarios(config), ...realScenarios];
  const engine = new RiskEngine();

  const matrix: ConfusionMatrix = {
    honest: { low: 0, medium: 0, high: 0 },
    cheat: { low: 0, medium: 0, high: 0 },
  };
  const misses: EvaluationMiss[] = [];

  for (const scenario of scenarios) {
    const res = engine.evaluate(scenario.input, config);
    matrix[scenario.expectedLabel][res.risk_level]++;

    if (scenario.expectedLabel === 'honest' && res.risk_level !== 'low') {
      misses.push({
        name: scenario.name,
        expectedLabel: 'honest',
        actualLevel: res.risk_level,
        riskScore: res.risk_score,
        signals: res.signals,
      });
    } else if (
      scenario.expectedLabel === 'cheat' &&
      levelRank(res.risk_level) < levelRank(scenario.expectedMinLevel)
    ) {
      misses.push({
        name: scenario.name,
        expectedLabel: 'cheat',
        actualLevel: res.risk_level,
        riskScore: res.risk_score,
        signals: res.signals,
      });
    }
  }

  const honestCount = matrix.honest.low + matrix.honest.medium + matrix.honest.high;
  const cheatCount = matrix.cheat.low + matrix.cheat.medium + matrix.cheat.high;
  const honestFlagged = matrix.honest.medium + matrix.honest.high;
  const cheatFlagged = matrix.cheat.medium + matrix.cheat.high;

  const falsePositiveRatePct =
    honestCount > 0 ? Math.round((honestFlagged / honestCount) * 10000) / 100 : 0;
  const honestHighRatePct =
    honestCount > 0 ? Math.round((matrix.honest.high / honestCount) * 10000) / 100 : 0;
  const detectionRatePct =
    cheatCount > 0 ? Math.round((cheatFlagged / cheatCount) * 10000) / 100 : 100;

  const targetsPassed =
    matrix.honest.high === 0 &&
    falsePositiveRatePct <= 2 &&
    cheatCount > 0 &&
    matrix.cheat.low === 0;

  return {
    totalScenarios: scenarios.length,
    honestCount,
    cheatCount,
    realGpxCount: realScenarios.length,
    matrix,
    falsePositiveRatePct,
    honestHighRatePct,
    detectionRatePct,
    misses,
    targetsPassed,
    warning,
  };
}
