import * as fs from 'fs';
import * as path from 'path';
import { validateRiskConfig } from '../../common/config/risk-config.provider';
import { RiskConfig } from '../../common/config/risk-config.types';
import { analyzeTrack } from './geometry';
import {
  BaselineDeviationDetector,
  DistanceMismatchDetector,
  DuplicateActivityDetector,
  DuplicateTrackDetector,
  ElitePaceDetector,
  ImpossibleDurationDetector,
  ImpossiblePaceDetector,
  ImpossibleSpeedDetector,
  MockLocationDetector,
  NewAccountEliteDetector,
  OverlappingActivitiesDetector,
  RepeatedPointsDetector,
  SmoothTrackDetector,
  SpeedJumpDetector,
  StepsPaceMismatchDetector,
  StraightLineDetector,
  StrideImplausibleDetector,
  TeleportDetector,
  TreadmillDailyCapDetector,
  TreadmillManualDetector,
  VehiclePatternDetector,
  WalkTooFastDetector,
  WeeklyJumpDetector,
} from './detectors';
import { ActivitySummaryInput, DetectorContext, TrackPoint } from './types';

const cfgPath = path.resolve(__dirname, '../../../config/risk-config.json');
const baseConfig: RiskConfig = validateRiskConfig(
  JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as unknown,
);

function makeLineTrack(
  count: number,
  stepS: number,
  speedMs: number,
  lateralNoiseLng = 0,
): TrackPoint[] {
  const pts: TrackPoint[] = [];
  let lat = 12.9716;
  const lng = 77.5946;
  for (let i = 0; i < count; i++) {
    const offsetLng = lateralNoiseLng === 0 ? 0 : i % 2 === 0 ? lateralNoiseLng : -lateralNoiseLng;
    pts.push({
      lat,
      lng: lng + offsetLng,
      t: i * stepS,
      acc: 5,
    });
    lat += (speedMs * stepS) / 111_320;
  }
  return pts;
}

function makeCtx(overrides: {
  activity?: Partial<ActivitySummaryInput>;
  track?: TrackPoint[] | null;
  baseline?: DetectorContext['baseline'];
  recentAssessments?: DetectorContext['recentAssessments'];
  matchingTrackFingerprints?: DetectorContext['matchingTrackFingerprints'];
  totalUserActivities?: number;
  fourWeekAvgWeeklyKm?: number | null;
  currentWeekPriorKm?: number;
  sameDayTreadmillDistanceM?: number;
  trackFingerprint?: string | null;
  analysisOverrides?: Partial<DetectorContext['analysis']>;
  config?: RiskConfig;
}): DetectorContext {
  const cfg = overrides.config ?? baseConfig;
  const activity: ActivitySummaryInput = {
    activity_id: 'a_01TEST',
    owner_id: 'u_01',
    owner_type: 'user',
    activity_type: 'run',
    started_at: '2026-12-01T06:00:00.000Z',
    ended_at: '2026-12-01T06:25:00.000Z',
    duration_s: 1500,
    distance_m: 5000,
    reported_distance_m: 5000,
    steps: null,
    source: null,
    room_id: null,
    device: { model: 'Pixel 8', app_version: '1.4.0', mock_location: false },
    track_available: true,
    avg_pace_s_per_km: 300,
    splits: [],
    ...overrides.activity,
  };
  const track = overrides.track !== undefined ? overrides.track : null;
  const analysis = {
    ...analyzeTrack(track, activity.distance_m, activity.duration_s, cfg),
    ...(overrides.analysisOverrides ?? {}),
  };
  return {
    activity,
    track,
    trackFetchFailed: false,
    baseline: overrides.baseline ?? null,
    recentAssessments: overrides.recentAssessments ?? [],
    matchingTrackFingerprints: overrides.matchingTrackFingerprints ?? [],
    totalUserActivities: overrides.totalUserActivities ?? 10,
    fourWeekAvgWeeklyKm: overrides.fourWeekAvgWeeklyKm ?? null,
    currentWeekPriorKm: overrides.currentWeekPriorKm ?? 0,
    sameDayTreadmillDistanceM: overrides.sameDayTreadmillDistanceM ?? 0,
    analysis,
    trackFingerprint: overrides.trackFingerprint ?? null,
  };
}

describe('Risk Engine Detectors (23 detectors + boundaries)', () => {
  it('ImpossiblePaceDetector fires below 5k impossible ceiling (150) and not at boundary', () => {
    const d = new ImpossiblePaceDetector();
    expect(
      d.evaluate(makeCtx({ activity: { distance_m: 5000, avg_pace_s_per_km: 150 } }), baseConfig),
    ).toEqual([]);
    const hit = d.evaluate(
      makeCtx({ activity: { distance_m: 5000, avg_pace_s_per_km: 149 } }),
      baseConfig,
    );
    expect(hit).toHaveLength(1);
    expect(hit[0].code).toBe('IMPOSSIBLE_PACE');
  });

  it('ElitePaceDetector fires strictly in [impossible, elite) band', () => {
    const d = new ElitePaceDetector();
    expect(
      d.evaluate(makeCtx({ activity: { distance_m: 5000, avg_pace_s_per_km: 170 } }), baseConfig),
    ).toEqual([]);
    expect(
      d.evaluate(makeCtx({ activity: { distance_m: 5000, avg_pace_s_per_km: 149 } }), baseConfig),
    ).toEqual([]);
    const hit = d.evaluate(
      makeCtx({ activity: { distance_m: 5000, avg_pace_s_per_km: 169 } }),
      baseConfig,
    );
    expect(hit[0].code).toBe('ELITE_PACE');
  });

  it('WalkTooFastDetector enforces max_walk_speed_kmh boundary (9 km/h)', () => {
    const d = new WalkTooFastDetector();
    expect(
      d.evaluate(
        makeCtx({ activity: { activity_type: 'walk', distance_m: 9000, duration_s: 3600 } }),
        baseConfig,
      ),
    ).toEqual([]);
    const hit = d.evaluate(
      makeCtx({ activity: { activity_type: 'walk', distance_m: 9050, duration_s: 3600 } }),
      baseConfig,
    );
    expect(hit[0].code).toBe('WALK_TOO_FAST');
  });

  it('ImpossibleSpeedDetector fires when smoothed > 12 m/s lasts > 3 s', () => {
    const d = new ImpossibleSpeedDetector();
    expect(
      d.evaluate(
        makeCtx({
          track: makeLineTrack(20, 1, 5),
          analysisOverrides: { max_smoothed_speed_ms: 13, max_smoothed_speed_duration_s: 3 },
        }),
        baseConfig,
      ),
    ).toEqual([]);
    const hit = d.evaluate(makeCtx({ track: makeLineTrack(20, 1, 13.5) }), baseConfig);
    expect(hit[0].code).toBe('IMPOSSIBLE_SPEED');
  });

  it('SpeedJumpDetector catches 3 m/s -> 7 m/s jump across 5s windows', () => {
    const d = new SpeedJumpDetector();
    const smoothTrack = makeLineTrack(20, 1, 3.2);
    expect(d.evaluate(makeCtx({ track: smoothTrack }), baseConfig)).toEqual([]);

    const jumpPts: TrackPoint[] = [...makeLineTrack(10, 1, 3.0)];
    let lastLat = jumpPts[jumpPts.length - 1].lat;
    for (let s = 10; s <= 20; s++) {
      lastLat += 7.5 / 111_320;
      jumpPts.push({ lat: lastLat, lng: 77.5946, t: s, acc: 5 });
    }
    const hit = d.evaluate(makeCtx({ track: jumpPts }), baseConfig);
    expect(hit[0].code).toBe('SPEED_JUMP');
  });

  it('TeleportDetector catches > teleport_ms jumps and large gap displacements without flagging short pause', () => {
    const d = new TeleportDetector();
    const normal = makeLineTrack(10, 5, 3.2);
    expect(d.evaluate(makeCtx({ track: normal }), baseConfig)).toEqual([]);

    const tp = makeLineTrack(10, 5, 3.2);
    tp[5] = { ...tp[5], lat: tp[4].lat + 300 / 111_320 };
    expect(d.evaluate(makeCtx({ track: tp }), baseConfig)[0].code).toBe('TELEPORT');

    const gapCheat = [
      { lat: 12.97, lng: 77.59, t: 0, acc: 5 },
      { lat: 12.98, lng: 77.59, t: 150, acc: 5 }, // >1100 m in 150 s (> gap_s=120)
    ];
    expect(d.evaluate(makeCtx({ track: gapCheat }), baseConfig)[0].code).toBe('TELEPORT');
  });

  it('StepsPaceMismatchDetector handles near-zero steps and out-of-band cadence', () => {
    const d = new StepsPaceMismatchDetector();
    // Normal ~170 spm at 300 s/km -> ok
    expect(
      d.evaluate(
        makeCtx({
          activity: { distance_m: 5000, duration_s: 1500, steps: 4250, avg_pace_s_per_km: 300 },
        }),
        baseConfig,
      ),
    ).toEqual([]);
    // Near-zero steps while running
    expect(
      d.evaluate(
        makeCtx({ activity: { distance_m: 5000, duration_s: 1500, steps: 5 } }),
        baseConfig,
      )[0].code,
    ).toBe('STEPS_PACE_MISMATCH');
    // Extreme high cadence outside band
    expect(
      d.evaluate(
        makeCtx({
          activity: { distance_m: 5000, duration_s: 1500, steps: 6500, avg_pace_s_per_km: 300 },
        }),
        baseConfig,
      )[0].code,
    ).toBe('STEPS_PACE_MISMATCH');
  });

  it('StrideImplausibleDetector enforces stride bounds on walks and treadmills', () => {
    const d = new StrideImplausibleDetector();
    expect(
      d.evaluate(
        makeCtx({ activity: { activity_type: 'walk', distance_m: 2000, steps: 2500 } }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      d.evaluate(
        makeCtx({ activity: { activity_type: 'treadmill', distance_m: 2000, steps: 500 } }),
        baseConfig,
      )[0].code,
    ).toBe('STRIDE_IMPLAUSIBLE');
    expect(
      d.evaluate(
        makeCtx({ activity: { activity_type: 'walk', distance_m: 2000, steps: 8000 } }),
        baseConfig,
      )[0].code,
    ).toBe('STRIDE_IMPLAUSIBLE');
  });

  it('VehiclePatternDetector catches constant >= 5.5 m/s over >= 3 km with low CV', () => {
    const d = new VehiclePatternDetector();
    const runTrack = makeLineTrack(300, 5, 3.2);
    expect(d.evaluate(makeCtx({ track: runTrack }), baseConfig)).toEqual([]);

    const carTrack = makeLineTrack(130, 5, 8.0);
    const hit = d.evaluate(makeCtx({ track: carTrack }), baseConfig);
    expect(hit[0].code).toBe('VEHICLE_PATTERN');
  });

  it('MockLocationDetector fires iff device.mock_location is true', () => {
    const d = new MockLocationDetector();
    expect(d.evaluate(makeCtx({}), baseConfig)).toEqual([]);
    expect(
      d.evaluate(
        makeCtx({ activity: { device: { model: 'P8', app_version: '1.0', mock_location: true } } }),
        baseConfig,
      )[0].code,
    ).toBe('MOCK_LOCATION');
  });

  it('SmoothTrackDetector fires on zero-jitter tracks >= 1 km and ignores natural noise', () => {
    const d = new SmoothTrackDetector();
    const smooth = makeLineTrack(80, 5, 3.5, 0);
    expect(d.evaluate(makeCtx({ track: smooth }), baseConfig)[0].code).toBe('SMOOTH_TRACK');

    const noisy = makeLineTrack(80, 5, 3.5, 0.00002); // ~2.2 m zig-zag
    expect(d.evaluate(makeCtx({ track: noisy }), baseConfig)).toEqual([]);
  });

  it('StraightLineDetector fires above max_straightness over >= straight_min_m', () => {
    const d = new StraightLineDetector();
    const shortLine = makeLineTrack(40, 5, 3.5); // ~700m < 2000m
    expect(d.evaluate(makeCtx({ track: shortLine }), baseConfig)).toEqual([]);

    const longLine = makeLineTrack(140, 5, 3.5); // ~2450m, straightness ~ 1.0
    expect(d.evaluate(makeCtx({ track: longLine }), baseConfig)[0].code).toBe('STRAIGHT_LINE');
  });

  it('RepeatedPointsDetector detects high repeated non-stationary points without false triggering long pauses', () => {
    const d = new RepeatedPointsDetector();
    const normal = makeLineTrack(30, 5, 3.3);
    expect(d.evaluate(makeCtx({ track: normal }), baseConfig)).toEqual([]);

    // Repeated 10s pairs across the whole track (> 0.4 fraction)
    const repeated = normal.map((p, i) => (i % 2 === 1 ? { ...normal[i - 1], t: p.t } : p));
    expect(d.evaluate(makeCtx({ track: repeated }), baseConfig)[0].code).toBe('REPEATED_POINTS');

    // One long stationary block >= 30s at start -> excluded cleanly
    const withPause: TrackPoint[] = [
      ...Array.from({ length: 12 }, (_, i) => ({ lat: 12.9716, lng: 77.5946, t: i * 5 })),
      ...makeLineTrack(15, 5, 3.3).map((p, idx) => ({ ...p, t: 60 + idx * 5 })),
    ];
    expect(d.evaluate(makeCtx({ track: withPause }), baseConfig)).toEqual([]);
  });

  it('DistanceMismatchDetector enforces max_distance_diff_pct (10%)', () => {
    const d = new DistanceMismatchDetector();
    expect(
      d.evaluate(
        makeCtx({ activity: { distance_m: 5000, reported_distance_m: 5500 } }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      d.evaluate(
        makeCtx({ activity: { distance_m: 5000, reported_distance_m: 5550 } }),
        baseConfig,
      )[0].code,
    ).toBe('DISTANCE_MISMATCH');
  });

  it('OverlappingActivitiesDetector checks overlap > overlap_s (60 s)', () => {
    const d = new OverlappingActivitiesDetector();
    const okPrior = {
      id: 'as_1',
      activity_id: 'a_other',
      owner_id: 'u_01',
      activity_type: 'run' as const,
      started_at: '2026-12-01T06:24:10.000Z', // 50s overlap <= 60s
      ended_at: '2026-12-01T06:50:00.000Z',
      distance_m: 4000,
      duration_s: 1500,
      avg_pace_s_per_km: 300,
      track_fingerprint: null,
      final_outcome: null,
      verdict: 'verified' as const,
    };
    expect(d.evaluate(makeCtx({ recentAssessments: [okPrior] }), baseConfig)).toEqual([]);

    const badPrior = { ...okPrior, started_at: '2026-12-01T06:23:00.000Z' }; // 120s overlap
    expect(d.evaluate(makeCtx({ recentAssessments: [badPrior] }), baseConfig)[0].code).toBe(
      'OVERLAPPING_ACTIVITIES',
    );
    expect(
      d.evaluate(
        makeCtx({
          recentAssessments: [
            { ...badPrior, activity_id: 'a_01TEST' },
            { ...badPrior, owner_id: 'u_other' },
          ],
        }),
        baseConfig,
      ),
    ).toEqual([]);
  });

  it('DuplicateActivityDetector checks start within 60 s and distance within 2%', () => {
    const d = new DuplicateActivityDetector();
    const dup = {
      id: 'as_dup',
      activity_id: 'a_dup',
      owner_id: 'u_01',
      activity_type: 'run' as const,
      started_at: '2026-12-01T06:00:30.000Z',
      ended_at: '2026-12-01T06:25:30.000Z',
      distance_m: 5050,
      duration_s: 1500,
      avg_pace_s_per_km: 300,
      track_fingerprint: null,
      final_outcome: null,
      verdict: 'verified' as const,
    };
    expect(d.evaluate(makeCtx({ recentAssessments: [dup] }), baseConfig)[0].code).toBe(
      'DUPLICATE_ACTIVITY',
    );
    expect(
      d.evaluate(
        makeCtx({
          recentAssessments: [
            { ...dup, distance_m: 5300 },
            { ...dup, started_at: '2026-12-01T08:00:00.000Z' },
            { ...dup, owner_id: 'u_other' },
            { ...dup, activity_id: 'a_01TEST' },
          ],
        }),
        baseConfig,
      ),
    ).toEqual([]);
  });

  it('DuplicateTrackDetector fires when fingerprint matches another activity', () => {
    const d = new DuplicateTrackDetector();
    expect(
      d.evaluate(
        makeCtx({ trackFingerprint: 'fp_abc', matchingTrackFingerprints: [] }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      d.evaluate(
        makeCtx({
          trackFingerprint: 'fp_abc',
          matchingTrackFingerprints: [{ activity_id: 'a_existing', owner_id: 'u_other' }],
        }),
        baseConfig,
      )[0].code,
    ).toBe('DUPLICATE_TRACK');
  });

  it('TreadmillManualDetector & TreadmillDailyCapDetector evaluate treadmill rules cleanly', () => {
    const manualDet = new TreadmillManualDetector();
    expect(
      manualDet.evaluate(
        makeCtx({ activity: { activity_type: 'treadmill', source: 'watch' } }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      manualDet.evaluate(
        makeCtx({ activity: { activity_type: 'treadmill', source: 'manual' } }),
        baseConfig,
      )[0].code,
    ).toBe('TREADMILL_MANUAL');
    expect(
      manualDet.evaluate(
        makeCtx({ activity: { activity_type: 'treadmill', source: 'console', steps: 0 } }),
        baseConfig,
      )[0].detail.measured,
    ).toBe('console_no_steps');
    expect(
      manualDet.evaluate(
        makeCtx({ activity: { activity_type: 'treadmill', source: 'console', steps: 3200 } }),
        baseConfig,
      ),
    ).toEqual([]);

    const capDet = new TreadmillDailyCapDetector();
    expect(
      capDet.evaluate(
        makeCtx({
          activity: { activity_type: 'treadmill', distance_m: 5000 },
          sameDayTreadmillDistanceM: 20_000,
        }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      capDet.evaluate(
        makeCtx({
          activity: { activity_type: 'treadmill', distance_m: 5100 },
          sameDayTreadmillDistanceM: 20_000,
        }),
        baseConfig,
      )[0].code,
    ).toBe('TREADMILL_DAILY_CAP');
    expect(
      capDet.evaluate(
        makeCtx({
          activity: { activity_type: 'treadmill', distance_m: 6000 },
          recentAssessments: [
            {
              id: 'as_tm1',
              activity_id: 'a_tm1',
              owner_id: 'u_01',
              activity_type: 'treadmill',
              started_at: '2026-12-01T04:00:00.000Z',
              ended_at: '2026-12-01T04:30:00.000Z',
              distance_m: 20_000,
              duration_s: 1800,
              avg_pace_s_per_km: null,
              track_fingerprint: null,
              final_outcome: 'cleared',
              verdict: 'verified',
            },
          ],
        }),
        baseConfig,
      )[0].code,
    ).toBe('TREADMILL_DAILY_CAP');
  });

  it('ImpossibleDurationDetector flags ultra-short high distance or inconsistent pace duration', () => {
    const d = new ImpossibleDurationDetector();
    expect(
      d.evaluate(
        makeCtx({ activity: { distance_m: 5000, duration_s: 1500, avg_pace_s_per_km: 300 } }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      d.evaluate(
        makeCtx({ activity: { distance_m: 500, duration_s: 10, avg_pace_s_per_km: 20 } }),
        baseConfig,
      )[0].code,
    ).toBe('IMPOSSIBLE_DURATION');
    expect(
      d.evaluate(
        makeCtx({ activity: { distance_m: 5000, duration_s: 500, avg_pace_s_per_km: 300 } }),
        baseConfig,
      )[0].code,
    ).toBe('IMPOSSIBLE_DURATION');
  });

  it('Personal-history detectors (BASELINE_DEVIATION, WEEKLY_JUMP, NEW_ACCOUNT_ELITE)', () => {
    const baseDet = new BaselineDeviationDetector();
    expect(
      baseDet.evaluate(
        makeCtx({
          activity: { distance_m: 5000, duration_s: 1500, avg_pace_s_per_km: 300 },
          baseline: { runs_count: 6, avg_pace_s_per_km: 340, best_5k_s: 1600, weekly_km: 20 },
        }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      baseDet.evaluate(
        makeCtx({
          activity: { distance_m: 5000, duration_s: 1200, avg_pace_s_per_km: 240 },
          baseline: { runs_count: 6, avg_pace_s_per_km: 340, best_5k_s: 1600, weekly_km: 20 },
        }),
        baseConfig,
      )[0].code,
    ).toBe('BASELINE_DEVIATION');
    // Best 5k improvement branch even when average pace is within threshold
    expect(
      baseDet.evaluate(
        makeCtx({
          activity: { distance_m: 5000, duration_s: 1450, avg_pace_s_per_km: 290 },
          baseline: { runs_count: 6, avg_pace_s_per_km: 300, best_5k_s: 1650, weekly_km: 20 },
        }),
        baseConfig,
      )[0].code,
    ).toBe('BASELINE_DEVIATION');

    const weekDet = new WeeklyJumpDetector();
    expect(
      weekDet.evaluate(
        makeCtx({
          activity: { distance_m: 10000 },
          fourWeekAvgWeeklyKm: 15,
          currentWeekPriorKm: 35,
        }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      weekDet.evaluate(
        makeCtx({
          activity: { distance_m: 11000 },
          fourWeekAvgWeeklyKm: 15,
          currentWeekPriorKm: 35,
        }),
        baseConfig,
      )[0].code,
    ).toBe('WEEKLY_JUMP');

    const newAccDet = new NewAccountEliteDetector();
    expect(
      newAccDet.evaluate(
        makeCtx({ activity: { distance_m: 5000, avg_pace_s_per_km: 165 }, totalUserActivities: 3 }),
        baseConfig,
      ),
    ).toEqual([]);
    expect(
      newAccDet.evaluate(
        makeCtx({ activity: { distance_m: 5000, avg_pace_s_per_km: 165 }, totalUserActivities: 1 }),
        baseConfig,
      )[0].code,
    ).toBe('NEW_ACCOUNT_ELITE');
    expect(
      newAccDet.evaluate(
        makeCtx({
          track: makeLineTrack(40, 5, 6.5), // ~1268 m in 195 s -> ~154 s/km (< 160 elite)
          activity: { distance_m: 1268, duration_s: 195 },
          totalUserActivities: 1,
        }),
        baseConfig,
      )[0].code,
    ).toBe('NEW_ACCOUNT_ELITE');
    expect(
      newAccDet.evaluate(
        makeCtx({ activity: { distance_m: 0, duration_s: 0 }, totalUserActivities: 1 }),
        baseConfig,
      ),
    ).toEqual([]);
  });

  it('DuplicateActivityDetector and DuplicateTrackDetector ignore the same activity_id on redelivery', () => {
    const dupAct = new DuplicateActivityDetector();
    const dupTrack = new DuplicateTrackDetector();
    const fp = 'fp_same_activity';
    const ctx = makeCtx({
      activity: {
        activity_id: 'a_same_1',
        owner_id: 'u_01',
        started_at: '2026-12-01T06:00:00.000Z',
        ended_at: '2026-12-01T06:25:00.000Z',
        distance_m: 5000,
      },
      trackFingerprint: fp,
      matchingTrackFingerprints: [{ activity_id: 'a_same_1', owner_id: 'u_01' }],
      recentAssessments: [
        {
          id: 'as_same_1',
          activity_id: 'a_same_1',
          owner_id: 'u_01',
          activity_type: 'run',
          started_at: '2026-12-01T06:00:00.000Z',
          ended_at: '2026-12-01T06:25:00.000Z',
          distance_m: 5000,
          duration_s: 1500,
          avg_pace_s_per_km: 300,
          track_fingerprint: fp,
          final_outcome: null,
          verdict: 'verified',
        },
      ],
    });
    expect(dupAct.evaluate(ctx, baseConfig)).toEqual([]);
    expect(dupTrack.evaluate(ctx, baseConfig)).toEqual([]);
  });
});
