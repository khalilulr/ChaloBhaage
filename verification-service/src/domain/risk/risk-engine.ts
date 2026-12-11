import { RiskConfig, SignalCode } from '../../common/config/risk-config.types';
import { isBaselineMature } from './baseline';
import { createDefaultDetectors } from './detectors';
import { analyzeTrack, computeTrackFingerprint } from './geometry';
import {
  ActivitySummaryInput,
  Detector,
  DetectorContext,
  RiskAssessmentResult,
  RiskEvaluationInput,
  RiskLevel,
  RiskSignal,
} from './types';

export const RISK_ENGINE_MODEL_VERSION = '2.0.0';

export const HARD_SIGNAL_CODES: ReadonlySet<SignalCode> = new Set<SignalCode>([
  'MOCK_LOCATION',
  'IMPOSSIBLE_PACE',
  'IMPOSSIBLE_SPEED',
  'OVERLAPPING_ACTIVITIES',
  'DUPLICATE_TRACK',
]);

/**
 * Pure, deterministic risk assessment engine (Section 6).
 * Contains zero network, database, or clock access.
 */
export class RiskEngine {
  private readonly detectors: Detector[];

  constructor(detectors: Detector[] = createDefaultDetectors()) {
    this.detectors = detectors;
  }

  evaluate(input: RiskEvaluationInput, config: RiskConfig): RiskAssessmentResult {
    const effectiveMockLocation = Boolean(
      input.mock_location ?? input.activity.mock_location ?? input.activity.device?.mock_location,
    );
    const effectiveSteps = input.steps !== undefined ? input.steps : input.activity.steps;
    const normalizedActivity: ActivitySummaryInput = {
      ...input.activity,
      steps: effectiveSteps,
      mock_location: effectiveMockLocation,
      device: {
        model: input.activity.device?.model ?? null,
        app_version: input.activity.device?.app_version ?? null,
        mock_location: effectiveMockLocation,
      },
    };

    const trackForAnalysis =
      input.trackFetchFailed || normalizedActivity.activity_type === 'treadmill'
        ? null
        : input.track;

    const analysis = analyzeTrack(
      trackForAnalysis,
      normalizedActivity.distance_m,
      normalizedActivity.duration_s,
      config,
    );

    const trackFingerprintObj =
      trackForAnalysis && trackForAnalysis.length >= 2
        ? computeTrackFingerprint(
            trackForAnalysis,
            config.detector_params.fingerprint_grid_m,
            config.detector_params.fingerprint_sample_points,
            config.detector_params.fingerprint_dp_tolerance_m,
          )
        : null;

    const recent = input.recentAssessments ?? [];
    const context: DetectorContext = {
      activity: normalizedActivity,
      track: trackForAnalysis,
      trackFetchFailed: Boolean(input.trackFetchFailed),
      baseline: input.baseline ?? null,
      recentAssessments: recent,
      matchingTrackFingerprints: input.matchingTrackFingerprints ?? [],
      totalUserActivities: input.totalUserActivities ?? recent.length,
      fourWeekAvgWeeklyKm: input.fourWeekAvgWeeklyKm ?? null,
      currentWeekPriorKm: input.currentWeekPriorKm ?? 0,
      sameDayTreadmillDistanceM: input.sameDayTreadmillDistanceM ?? 0,
      analysis,
      trackFingerprint: trackFingerprintObj?.hash ?? null,
    };

    const mature = isBaselineMature(context.baseline, config);
    const signals: RiskSignal[] = [];

    if (
      context.trackFetchFailed &&
      context.activity.track_available &&
      context.activity.activity_type !== 'treadmill'
    ) {
      signals.push({
        code: 'ANALYSIS_UNAVAILABLE',
        weight: config.weights.ANALYSIS_UNAVAILABLE,
        detail: { measured: 'track_unavailable', threshold: 1 },
      });
    }

    for (const detector of this.detectors) {
      const emitted = detector.evaluate(context, config);
      for (const sig of emitted) {
        const multiplier =
          detector.category === 'personal_history' && !mature
            ? config.new_user_history_multiplier
            : 1;
        signals.push({
          ...sig,
          weight: Math.round(sig.weight * multiplier * 100) / 100,
        });
      }
    }

    return scoreSignals(signals, config, {
      analysis,
      trackFingerprint: context.trackFingerprint,
    });
  }
}

export function scoreSignals(
  signals: RiskSignal[],
  config: RiskConfig,
  extras?: {
    analysis?: RiskAssessmentResult['analysis'];
    trackFingerprint?: string | null;
  },
): RiskAssessmentResult {
  const rawSum = signals.reduce((sum, s) => sum + s.weight, 0);
  const riskScore = Math.min(100, Math.round(rawSum * 100) / 100);

  let riskLevel: RiskLevel = 'low';
  if (riskScore >= config.levels.high_from) {
    riskLevel = 'high';
  } else if (riskScore >= config.levels.medium_from) {
    riskLevel = 'medium';
  }

  const hasHardSignal = signals.some((s) => HARD_SIGNAL_CODES.has(s.code));
  if (hasHardSignal && riskLevel === 'low') {
    riskLevel = 'medium';
  }

  const verdict = riskLevel === 'low' ? 'verified' : 'flagged';

  return {
    risk_score: riskScore,
    risk_level: riskLevel,
    verdict,
    signals,
    analysis: extras?.analysis ?? analyzeTrack(null, 0, 0, config),
    track_fingerprint: extras?.trackFingerprint ?? null,
    config_version: config.version,
    model_version: RISK_ENGINE_MODEL_VERSION,
  };
}

/**
 * Normalizes an incoming activity.submitted event payload cleanly into ActivitySummaryInput,
 * supporting optional fields safely without failing when optional telemetry is null/absent.
 */
export function activitySummaryFromSubmittedPayload(
  payload: Record<string, unknown>,
): ActivitySummaryInput & {
  device: { model: string | null; app_version: string | null; mock_location: boolean };
} {
  const rawDevice = (payload.device ?? {}) as Record<string, unknown>;
  const computedDist =
    typeof payload.computed_distance_m === 'number'
      ? payload.computed_distance_m
      : typeof payload.distance_m === 'number'
        ? payload.distance_m
        : 0;
  const durationS = typeof payload.duration_s === 'number' ? payload.duration_s : 0;
  const rawType = payload.type ?? payload.activity_type;
  const mockLocation = Boolean(payload.mock_location ?? rawDevice.mock_location);

  const normalizedSplits: ActivitySummaryInput['splits'] = Array.isArray(payload.splits)
    ? payload.splits.map((item, idx) => {
        if (typeof item === 'number') {
          return { km: idx + 1, seconds: item };
        }
        const obj = item as Record<string, unknown>;
        return {
          km: typeof obj?.km === 'number' ? obj.km : idx + 1,
          seconds: typeof obj?.seconds === 'number' ? obj.seconds : 0,
        };
      })
    : [];

  return {
    activity_id: String(payload.activity_id ?? ''),
    owner_id: String(payload.owner_id ?? ''),
    owner_type: payload.owner_type === 'guest' ? 'guest' : 'user',
    activity_type: (rawType as ActivitySummaryInput['activity_type']) ?? 'run',
    started_at: String(payload.started_at ?? ''),
    ended_at: String(payload.ended_at ?? ''),
    duration_s: durationS,
    distance_m: computedDist,
    reported_distance_m:
      typeof payload.reported_distance_m === 'number' ? payload.reported_distance_m : null,
    steps: typeof payload.steps === 'number' ? payload.steps : null,
    mock_location: mockLocation,
    source: typeof payload.source === 'string' ? payload.source : null,
    room_id: typeof payload.room_id === 'string' ? payload.room_id : null,
    device: {
      model: typeof rawDevice.model === 'string' ? rawDevice.model : null,
      app_version: typeof rawDevice.app_version === 'string' ? rawDevice.app_version : null,
      mock_location: mockLocation,
    },
    track_available:
      typeof payload.track_available === 'boolean'
        ? payload.track_available
        : Boolean(payload.track_ref),
    avg_pace_s_per_km:
      typeof payload.avg_pace_s_per_km === 'number'
        ? payload.avg_pace_s_per_km
        : computedDist > 0 && durationS > 0
          ? Math.round(durationS / (computedDist / 1000))
          : null,
    splits: normalizedSplits,
    point_count: typeof payload.point_count === 'number' ? payload.point_count : undefined,
    dropped_points: typeof payload.dropped_points === 'number' ? payload.dropped_points : undefined,
  };
}
