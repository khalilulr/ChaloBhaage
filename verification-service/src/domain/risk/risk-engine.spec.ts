import * as fs from 'fs';
import * as path from 'path';
import * as fc from 'fast-check';
import { validateRiskConfig } from '../../common/config/risk-config.provider';
import { RiskConfig } from '../../common/config/risk-config.types';
import {
  computeActivityBest5kS,
  findPaceBand,
  resolvePaceSPerKm,
  updateBaselineFromAssessment,
} from './baseline';
import {
  analyzeTrack,
  computeTrackFingerprint,
  fingerprintSimilarity,
  perpendicularDistanceM,
  resampleEvenlyByDistance,
  simplifyTrackDp,
} from './geometry';
import { activitySummaryFromSubmittedPayload, RiskEngine, scoreSignals } from './risk-engine';
import { ActivitySummaryInput, RiskSignal, TrackPoint } from './types';

const cfgPath = path.resolve(__dirname, '../../../config/risk-config.json');
const baseConfig: RiskConfig = validateRiskConfig(
  JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as unknown,
);

function buildSampleTrack(count: number, noiseAmp = 0.00002): TrackPoint[] {
  const pts: TrackPoint[] = [];
  let lat = 12.9716;
  let lng = 77.5946;
  for (let i = 0; i < count; i++) {
    const jitter = (i % 2 === 0 ? 1 : -1) * noiseAmp;
    pts.push({
      lat: lat + jitter * Math.cos(i / 5),
      lng: lng + jitter * Math.sin(i / 5),
      t: i * 5,
      acc: 6,
    });
    lat += (16 * Math.cos(i * 0.02)) / 111_320;
    lng += (16 * Math.sin(i * 0.02)) / (111_320 * Math.cos((lat * Math.PI) / 180));
  }
  return pts;
}

describe('RiskEngine Core Scoring, Fingerprint, Baseline, and Property Tests', () => {
  const engine = new RiskEngine();

  it('enforces level boundaries (29 -> low, 30 -> medium, 59 -> medium, 60 -> high) and 100 cap', () => {
    expect(
      scoreSignals([{ code: 'ELITE_PACE', weight: 29, detail: {} }], baseConfig),
    ).toMatchObject({
      risk_score: 29,
      risk_level: 'low',
      verdict: 'verified',
    });
    expect(
      scoreSignals([{ code: 'SMOOTH_TRACK', weight: 30, detail: {} }], baseConfig),
    ).toMatchObject({
      risk_score: 30,
      risk_level: 'medium',
      verdict: 'flagged',
    });
    expect(
      scoreSignals(
        [
          { code: 'SMOOTH_TRACK', weight: 30, detail: {} },
          { code: 'ELITE_PACE', weight: 29, detail: {} },
        ],
        baseConfig,
      ),
    ).toMatchObject({
      risk_score: 59,
      risk_level: 'medium',
      verdict: 'flagged',
    });
    expect(
      scoreSignals([{ code: 'VEHICLE_PATTERN', weight: 60, detail: {} }], baseConfig),
    ).toMatchObject({
      risk_score: 60,
      risk_level: 'high',
      verdict: 'flagged',
    });
    expect(
      scoreSignals(
        [
          { code: 'VEHICLE_PATTERN', weight: 70, detail: {} },
          { code: 'STRAIGHT_LINE', weight: 60, detail: {} },
        ],
        baseConfig,
      ).risk_score,
    ).toBe(100);
  });

  it('applies hard-signal floor so any hard signal forces >= medium even if weight sum < 30', () => {
    const lowWeightConfig: RiskConfig = {
      ...baseConfig,
      weights: { ...baseConfig.weights, MOCK_LOCATION: 10 },
    };
    const res = scoreSignals([{ code: 'MOCK_LOCATION', weight: 10, detail: {} }], lowWeightConfig);
    expect(res.risk_score).toBe(10);
    expect(res.risk_level).toBe('medium');
    expect(res.verdict).toBe('flagged');
  });

  it('softens personal-history weights in gentle mode when immature, never human-possibility signals', () => {
    const activity: ActivitySummaryInput = {
      activity_id: 'a_gentle',
      owner_id: 'u_gentle',
      owner_type: 'user',
      activity_type: 'run',
      started_at: '2026-12-01T06:00:00.000Z',
      ended_at: '2026-12-01T06:15:00.000Z',
      duration_s: 900,
      distance_m: 5000,
      avg_pace_s_per_km: 165, // ELITE_PACE (20, human) + NEW_ACCOUNT_ELITE (15 * 0.5 = 7.5, personal)
      device: { model: 'P8', app_version: '1.0', mock_location: false },
      track_available: false,
    };

    const immatureRes = engine.evaluate(
      {
        activity,
        track: null,
        totalUserActivities: 1,
        baseline: { runs_count: 1, avg_pace_s_per_km: 240, best_5k_s: 1200, weekly_km: 15 },
      },
      baseConfig,
    );
    const sigElite = immatureRes.signals.find((s) => s.code === 'ELITE_PACE');
    const sigNewAcc = immatureRes.signals.find((s) => s.code === 'NEW_ACCOUNT_ELITE');
    const sigBaseDev = immatureRes.signals.find((s) => s.code === 'BASELINE_DEVIATION');
    expect(sigElite?.weight).toBe(20);
    expect(sigNewAcc?.weight).toBe(7.5);
    expect(sigBaseDev?.weight).toBe(15);

    const matureRes = engine.evaluate(
      {
        activity,
        track: null,
        totalUserActivities: 1,
        baseline: { runs_count: 6, avg_pace_s_per_km: 240, best_5k_s: 1200, weekly_km: 15 },
      },
      baseConfig,
    );
    expect(matureRes.signals.find((s) => s.code === 'NEW_ACCOUNT_ELITE')?.weight).toBe(15);
    expect(matureRes.signals.find((s) => s.code === 'BASELINE_DEVIATION')?.weight).toBe(30);
  });

  it('triggers ANALYSIS_UNAVAILABLE (medium, flagged) when track_available=true but fetch fails', () => {
    const res = engine.evaluate(
      {
        activity: {
          activity_id: 'a_unavail',
          owner_id: 'u_1',
          owner_type: 'user',
          activity_type: 'run',
          started_at: '2026-12-01T06:00:00.000Z',
          ended_at: '2026-12-01T06:25:00.000Z',
          duration_s: 1500,
          distance_m: 5000,
          device: { model: null, app_version: null, mock_location: false },
          track_available: true,
        },
        track: null,
        trackFetchFailed: true,
      },
      baseConfig,
    );
    expect(res.signals.map((s) => s.code)).toContain('ANALYSIS_UNAVAILABLE');
    expect(res.risk_level).toBe('medium');
    expect(res.verdict).toBe('flagged');
  });

  it('is 100% deterministic across repeated evaluations and updates baseline only on verified/cleared', () => {
    const track = buildSampleTrack(80);
    const input = {
      activity: {
        activity_id: 'a_det',
        owner_id: 'u_det',
        owner_type: 'user' as const,
        activity_type: 'run' as const,
        started_at: '2026-12-01T06:00:00.000Z',
        ended_at: '2026-12-01T06:20:00.000Z',
        duration_s: 1200,
        distance_m: 3800,
        device: { model: 'Pixel', app_version: '1.0', mock_location: false },
        track_available: true,
      },
      track,
    };
    const r1 = engine.evaluate(input, baseConfig);
    const r2 = engine.evaluate(input, baseConfig);
    expect(r1).toEqual(r2);

    const b0 = updateBaselineFromAssessment(
      null,
      {
        activity_type: 'run',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        verdict_outcome: 'flagged',
      },
      [],
      baseConfig,
    );
    expect(b0.runs_count).toBe(0);

    const b1 = updateBaselineFromAssessment(
      b0,
      {
        activity_type: 'run',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        splits: [
          { km: 1, seconds: 295 },
          { km: 2, seconds: 300 },
          { km: 3, seconds: 300 },
          { km: 4, seconds: 300 },
          { km: 5, seconds: 305 },
        ],
        verdict_outcome: 'verified',
      },
      [15000],
      baseConfig,
    );
    expect(b1).toEqual({
      runs_count: 1,
      avg_pace_s_per_km: 300,
      best_5k_s: 1500,
      weekly_km: 5,
    });
  });

  it('produces stable track fingerprints under tiny noise and distinct fingerprints for different routes', () => {
    const track = buildSampleTrack(120);
    const slightlyNoisy = track.map((p, idx) => ({
      ...p,
      lat: p.lat + (idx % 2 === 0 ? 0.00001 : -0.00001), // ~1.1 m
      lng: p.lng + (idx % 3 === 0 ? 0.00001 : -0.00001),
    }));
    const otherRoute = track.map((p) => ({ ...p, lat: p.lat + 0.02, lng: p.lng + 0.02 }));

    const fp1 = computeTrackFingerprint(track, 5, 40, 15)!;
    const fp1Again = computeTrackFingerprint(track, 5, 40, 15)!;
    const fpNoisy = computeTrackFingerprint(slightlyNoisy, 5, 40, 15)!;
    const fpOther = computeTrackFingerprint(otherRoute, 5, 40, 15)!;

    expect(fp1.hash).toBe(fp1Again.hash);
    expect(fp1.hash).not.toBe(fpOther.hash);
    expect(fingerprintSimilarity(fp1.cells, fpNoisy.cells, 1)).toBeGreaterThanOrEqual(0.8);
    expect(fingerprintSimilarity(fp1.cells, fpOther.cells, 1)).toBe(0);
  });

  it('normalizes both enriched and legacy activity.submitted payloads safely', () => {
    const legacy = activitySummaryFromSubmittedPayload({
      activity_id: 'a_leg',
      owner_id: 'u_1',
      activity_type: 'run',
      started_at: '2026-12-01T06:00:00.000Z',
      ended_at: '2026-12-01T06:25:00.000Z',
      duration_s: 1500,
      distance_m: 5000,
      track_ref: 'tracks/2026/12/a_leg.json.gz',
    });
    expect(legacy.owner_type).toBe('user');
    expect(legacy.device.mock_location).toBe(false);
    expect(legacy.track_available).toBe(true);
    expect(legacy.steps).toBeNull();

    const enriched = activitySummaryFromSubmittedPayload({
      activity_id: 'a_enr',
      owner_id: 'g_1',
      owner_type: 'guest',
      activity_type: 'walk',
      started_at: '2026-12-01T06:00:00.000Z',
      ended_at: '2026-12-01T06:30:00.000Z',
      duration_s: 1800,
      computed_distance_m: 3000,
      reported_distance_m: 3050,
      steps: 3900,
      source: 'gps',
      room_id: 'room_1',
      avg_pace_s_per_km: 600,
      splits: [{ km: 1, seconds: 600 }],
      point_count: 180,
      dropped_points: 2,
      device: { model: 'Pixel 8', app_version: '1.4.0', mock_location: true },
      track_available: false,
    });
    expect(enriched.owner_type).toBe('guest');
    expect(enriched.device).toEqual({
      model: 'Pixel 8',
      app_version: '1.4.0',
      mock_location: true,
    });
    expect(enriched.track_available).toBe(false);
    expect(enriched.steps).toBe(3900);
    expect(enriched.point_count).toBe(180);

    const canonical = activitySummaryFromSubmittedPayload({
      activity_id: 'a_canon',
      owner_id: 'u_canon',
      owner_type: 'user',
      type: 'run',
      source: 'gps',
      started_at: '2026-12-01T06:00:00.000Z',
      ended_at: '2026-12-01T06:25:00.000Z',
      distance_m: 5000,
      reported_distance_m: 5000,
      computed_distance_m: 5000,
      duration_s: 1500,
      steps: 4100,
      avg_pace_s_per_km: 300,
      splits: [300, 300, 300, 300, 300],
      point_count: 150,
      dropped_points: 0,
      device: { model: 'Pixel 8', app_version: '1.4.0', mock_location: false },
      room_id: null,
      track_available: true,
    });
    expect(canonical.activity_type).toBe('run');
    expect(canonical.splits).toHaveLength(5);
    expect(canonical.splits?.[0]).toEqual({ km: 1, seconds: 300 });
  });

  it('accepts optional top-level mock_location and steps on engine input', () => {
    const res = engine.evaluate(
      {
        activity: {
          activity_id: 'a_opt',
          owner_id: 'u_opt',
          owner_type: 'user',
          activity_type: 'walk',
          started_at: '2026-12-01T06:00:00.000Z',
          ended_at: '2026-12-01T06:20:00.000Z',
          duration_s: 1200,
          distance_m: 2000,
          track_available: false,
          mock_location: false,
        },
        track: null,
        mock_location: true,
        steps: 2500,
      },
      baseConfig,
    );
    expect(res.signals.map((s) => s.code)).toContain('MOCK_LOCATION');
    expect(res.verdict).toBe('flagged');
  });

  it('handles geometry and baseline edge cases cleanly cleanly', () => {
    // Geometry edge cases: empty / 1-pt / coincident / DP budget reduction
    expect(resampleEvenlyByDistance([], 10)).toEqual([]);
    expect(resampleEvenlyByDistance([{ lat: 12.9, lng: 77.5, t: 0 }], 5)).toEqual([
      { lat: 12.9, lng: 77.5 },
    ]);
    expect(
      resampleEvenlyByDistance(
        [
          { lat: 12.9, lng: 77.5, t: 0 },
          { lat: 12.9, lng: 77.5, t: 5 },
        ],
        4,
      ),
    ).toHaveLength(4);
    expect(
      perpendicularDistanceM(
        { lat: 12.91, lng: 77.5 },
        { lat: 12.9, lng: 77.5 },
        { lat: 12.9, lng: 77.5 },
      ),
    ).toBeGreaterThan(0);
    const zigZag = Array.from({ length: 40 }, (_, i) => ({
      lat: 12.9 + i * 0.001,
      lng: 77.5 + (i % 2 === 0 ? 0.001 : -0.001),
      t: i * 5,
    }));
    expect(simplifyTrackDp(zigZag, 1, 10).length).toBeLessThanOrEqual(10);
    expect(simplifyTrackDp(zigZag.slice(0, 2), 5)).toHaveLength(2);
    expect(computeTrackFingerprint([{ lat: 12.9, lng: 77.5, t: 0 }], 5, 40, 15)).toBeNull();
    expect(
      analyzeTrack([{ lat: 12.9, lng: 77.5, t: 0 }], 0, 0, baseConfig).avg_pace_s_per_km,
    ).toBeNull();
    const stationaryLong = [
      { lat: 12.9, lng: 77.5, t: 0, acc: 5 },
      { lat: 12.9, lng: 77.5, t: 60, acc: 5 },
    ];
    const statMetrics = analyzeTrack(stationaryLong, 0, 60, baseConfig);
    expect(statMetrics.lateral_noise_median_m).toBeNull();
    expect(statMetrics.repeat_fraction).toBe(0);
    const shortDup = [
      { lat: 12.9, lng: 77.5, t: 0, acc: 5 },
      { lat: 12.9, lng: 77.5, t: 2, acc: 5 },
      { lat: 12.9, lng: 77.5, t: 4, acc: 5 },
    ];
    expect(analyzeTrack(shortDup, 0, 4, baseConfig).repeat_fraction).toBe(1);
    const noisyFallback = [
      { lat: 12.9, lng: 77.5, t: 0, acc: 100 },
      { lat: 12.905, lng: 77.5, t: 60, acc: 100 },
    ];
    expect(analyzeTrack(noisyFallback, 500, 60, baseConfig).dropped_points).toBe(2);
    const minimal = activitySummaryFromSubmittedPayload({});
    expect(minimal.activity_id).toBe('');
    expect(minimal.avg_pace_s_per_km).toBeNull();

    // Baseline edge cases
    expect(findPaceBand(2_000_000, baseConfig).up_to_m).toBe(999999);
    expect(resolvePaceSPerKm({ distance_m: 0, duration_s: 0 })).toBeNull();
    expect(
      computeActivityBest5kS({
        activity_id: 'a_b5',
        owner_id: 'u_b5',
        owner_type: 'user',
        activity_type: 'run',
        started_at: '',
        ended_at: '',
        duration_s: 1500,
        distance_m: 6000,
        device: { model: null, app_version: null, mock_location: false },
        track_available: false,
        splits: [
          { km: 1, seconds: 250 },
          { km: 3, seconds: 250 },
          { km: 4, seconds: 250 },
          { km: 5, seconds: 250 },
          { km: 6, seconds: 250 },
        ],
      }),
    ).toBe(1250);
    expect(
      computeActivityBest5kS({
        activity_id: 'a_b0',
        owner_id: 'u_b5',
        owner_type: 'user',
        activity_type: 'walk',
        started_at: '',
        ended_at: '',
        duration_s: 1500,
        distance_m: 6000,
        device: { model: null, app_version: null, mock_location: false },
        track_available: false,
      }),
    ).toBeNull();
  });

  it('rejects invalid risk configs (wrong types, bounds, cadence order)', () => {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>;
    expect(() => validateRiskConfig({ ...raw, version: 'one' })).toThrow(/Invalid risk config/);
    expect(() => validateRiskConfig({ ...raw, stride_min_m: 1.5, stride_max_m: 1.0 })).toThrow(
      /stride_min_m/,
    );
    expect(() =>
      validateRiskConfig({
        ...raw,
        detector_params: {
          ...(raw.detector_params as Record<string, unknown>),
          cadence_bands_spm: [{ up_to_pace_s_per_km: 300, min_spm: 200, max_spm: 150 }],
        },
      }),
    ).toThrow(/cadence_bands_spm/);
  });

  describe('Property tests (fast-check)', () => {
    it('risk_score is always within [0, 100] and adding signals never lowers score', () => {
      const codeArb = fc.constantFrom(
        'IMPOSSIBLE_PACE',
        'ELITE_PACE',
        'VEHICLE_PATTERN',
        'MOCK_LOCATION',
        'SMOOTH_TRACK',
        'TREADMILL_MANUAL',
      ) as fc.Arbitrary<RiskSignal['code']>;

      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              code: codeArb,
              weight: fc.double({ min: 0, max: 100, noNaN: true }),
              detail: fc.constant({}),
            }),
            { maxLength: 10 },
          ),
          codeArb,
          fc.double({ min: 0, max: 50, noNaN: true }),
          (signals, extraCode, extraWeight) => {
            const r1 = scoreSignals(signals, baseConfig);
            const r2 = scoreSignals(
              [...signals, { code: extraCode, weight: extraWeight, detail: {} }],
              baseConfig,
            );
            expect(r1.risk_score).toBeGreaterThanOrEqual(0);
            expect(r1.risk_score).toBeLessThanOrEqual(100);
            expect(r2.risk_score).toBeGreaterThanOrEqual(r1.risk_score);
          },
        ),
      );
    });

    it('reversing a track preserves speed-based signals (IMPOSSIBLE_SPEED, TELEPORT, VEHICLE_PATTERN)', () => {
      fc.assert(
        fc.property(
          fc.array(fc.double({ min: 2, max: 25, noNaN: true }), { minLength: 30, maxLength: 50 }),
          (speeds) => {
            const forward: TrackPoint[] = [];
            let lat = 12.9716;
            for (let i = 0; i < speeds.length; i++) {
              forward.push({ lat, lng: 77.5946, t: i * 10, acc: 5 });
              lat += (speeds[i] * 10) / 111_320;
            }
            const totalT = forward[forward.length - 1].t;
            const reversed: TrackPoint[] = [...forward]
              .reverse()
              .map((p) => ({ ...p, t: totalT - p.t }));

            const mkActivity = (): ActivitySummaryInput => ({
              activity_id: 'a_prop',
              owner_id: 'u_prop',
              owner_type: 'user',
              activity_type: 'run',
              started_at: '2026-12-01T06:00:00.000Z',
              ended_at: '2026-12-01T06:20:00.000Z',
              duration_s: Math.max(1, totalT),
              distance_m: 3500,
              device: { model: null, app_version: null, mock_location: false },
              track_available: true,
            });

            const resFwd = engine.evaluate({ activity: mkActivity(), track: forward }, baseConfig);
            const resRev = engine.evaluate({ activity: mkActivity(), track: reversed }, baseConfig);
            const pickSpeedSignals = (s: RiskSignal[]) =>
              s
                .filter((x) => ['IMPOSSIBLE_SPEED', 'TELEPORT', 'VEHICLE_PATTERN'].includes(x.code))
                .map((x) => x.code)
                .sort();

            expect(pickSpeedSignals(resFwd.signals)).toEqual(pickSpeedSignals(resRev.signals));
          },
        ),
        { numRuns: 30 },
      );
    });
  });
});
