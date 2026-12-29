import { RiskConfig, SignalCode } from '../../../common/config/risk-config.types';
import { computeActivityBest5kS, findPaceBand, resolvePaceSPerKm } from '../baseline';
import { Detector, DetectorContext, RiskSignal } from '../types';

function makeSignal(
  code: SignalCode,
  config: RiskConfig,
  measured: unknown,
  threshold: unknown,
  extra?: Record<string, unknown>,
): RiskSignal {
  return {
    code,
    weight: config.weights[code],
    detail: {
      measured,
      threshold,
      ...(extra ?? {}),
    },
  };
}

function effectiveDistanceM(ctx: DetectorContext): number {
  return ctx.track ? ctx.analysis.filtered_distance_m : ctx.activity.distance_m;
}

function effectivePaceSPerKm(ctx: DetectorContext): number | null {
  if (ctx.track && ctx.analysis.avg_pace_s_per_km !== null) {
    return ctx.analysis.avg_pace_s_per_km;
  }
  return resolvePaceSPerKm(ctx.activity);
}

export class ImpossiblePaceDetector implements Detector {
  readonly code: SignalCode = 'IMPOSSIBLE_PACE';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (context.activity.activity_type !== 'run') return [];
    const distM = effectiveDistanceM(context);
    const pace = effectivePaceSPerKm(context);
    if (distM <= 0 || pace === null || pace <= 0) return [];
    const band = findPaceBand(distM, config);
    if (pace < band.impossible) {
      return [makeSignal(this.code, config, pace, band.impossible, { distance_m: distM })];
    }
    return [];
  }
}

export class ElitePaceDetector implements Detector {
  readonly code: SignalCode = 'ELITE_PACE';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (context.activity.activity_type !== 'run') return [];
    const distM = effectiveDistanceM(context);
    const pace = effectivePaceSPerKm(context);
    if (distM <= 0 || pace === null || pace <= 0) return [];
    const band = findPaceBand(distM, config);
    if (pace >= band.impossible && pace < band.elite) {
      return [makeSignal(this.code, config, pace, band.elite, { distance_m: distM })];
    }
    return [];
  }
}

export class WalkTooFastDetector implements Detector {
  readonly code: SignalCode = 'WALK_TOO_FAST';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (context.activity.activity_type !== 'walk') return [];
    const distM = effectiveDistanceM(context);
    const durS = context.activity.duration_s;
    if (distM <= 0 || durS <= 0) return [];
    const speedKmh = Math.round((distM / 1000 / (durS / 3600)) * 100) / 100;
    if (speedKmh > config.max_walk_speed_kmh) {
      return [makeSignal(this.code, config, speedKmh, config.max_walk_speed_kmh)];
    }
    return [];
  }
}

export class ImpossibleSpeedDetector implements Detector {
  readonly code: SignalCode = 'IMPOSSIBLE_SPEED';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (!context.track || context.activity.activity_type === 'treadmill') return [];
    if (context.analysis.max_smoothed_speed_duration_s > config.max_speed_seconds) {
      return [
        makeSignal(
          this.code,
          config,
          context.analysis.max_smoothed_speed_duration_s,
          config.max_speed_seconds,
          { max_smoothed_speed_ms: context.analysis.max_smoothed_speed_ms },
        ),
      ];
    }
    return [];
  }
}

export class SpeedJumpDetector implements Detector {
  readonly code: SignalCode = 'SPEED_JUMP';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (!context.track || context.activity.activity_type === 'treadmill') return [];
    if (context.analysis.max_speed_jump_ms > config.max_accel_ms2) {
      return [
        makeSignal(this.code, config, context.analysis.max_speed_jump_ms, config.max_accel_ms2),
      ];
    }
    return [];
  }
}

export class TeleportDetector implements Detector {
  readonly code: SignalCode = 'TELEPORT';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (!context.track || context.activity.activity_type === 'treadmill') return [];
    if (
      context.analysis.max_teleport_speed_ms > config.teleport_ms ||
      context.analysis.has_large_gap_displacement
    ) {
      return [
        makeSignal(this.code, config, context.analysis.max_teleport_speed_ms, config.teleport_ms, {
          has_large_gap_displacement: context.analysis.has_large_gap_displacement,
          max_gap_displacement_m: context.analysis.max_gap_displacement_m,
        }),
      ];
    }
    return [];
  }
}

export class StepsPaceMismatchDetector implements Detector {
  readonly code: SignalCode = 'STEPS_PACE_MISMATCH';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    const steps = context.activity.steps;
    if (steps === undefined || steps === null) return [];
    const durS = context.activity.duration_s;
    const distM = effectiveDistanceM(context);
    if (durS <= 0 || distM <= 0) return [];

    const params = config.detector_params;
    const speedMs = distM / durS;
    if (
      distM >= params.min_moving_distance_m &&
      speedMs >= params.min_moving_speed_ms &&
      steps < params.min_steps_when_moving
    ) {
      return [
        makeSignal(this.code, config, steps, params.min_steps_when_moving, {
          reason: 'near_zero_steps_while_moving',
          speed_ms: Math.round(speedMs * 100) / 100,
        }),
      ];
    }

    const pace = effectivePaceSPerKm(context);
    if (pace === null || pace <= 0) return [];
    const cadenceSpm = Math.round((steps / durS) * 60 * 10) / 10;
    const bands = params.cadence_bands_spm;
    let band = bands[bands.length - 1];
    for (const candidate of bands) {
      if (pace <= candidate.up_to_pace_s_per_km) {
        band = candidate;
        break;
      }
    }

    if (cadenceSpm < band.min_spm || cadenceSpm > band.max_spm) {
      return [
        makeSignal(this.code, config, cadenceSpm, `${band.min_spm}-${band.max_spm}`, {
          pace_s_per_km: pace,
        }),
      ];
    }
    return [];
  }
}

export class StrideImplausibleDetector implements Detector {
  readonly code: SignalCode = 'STRIDE_IMPLAUSIBLE';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    const type = context.activity.activity_type;
    if (type !== 'walk' && type !== 'treadmill') return [];
    const steps = context.activity.steps;
    const distM = effectiveDistanceM(context);
    if (steps === undefined || steps === null || steps <= 0 || distM <= 0) return [];

    const strideM = Math.round((distM / steps) * 1000) / 1000;
    if (strideM < config.stride_min_m || strideM > config.stride_max_m) {
      return [
        makeSignal(this.code, config, strideM, `${config.stride_min_m}-${config.stride_max_m}`),
      ];
    }
    return [];
  }
}

export class VehiclePatternDetector implements Detector {
  readonly code: SignalCode = 'VEHICLE_PATTERN';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (!context.track || context.activity.activity_type === 'treadmill') return [];
    const distM = context.analysis.filtered_distance_m;
    const avgMs = context.analysis.vehicle_window_avg_ms;
    const minMs = context.analysis.vehicle_window_min_ms;
    const cv = context.analysis.vehicle_window_speed_cv;
    if (distM < config.vehicle.min_distance_m || avgMs === null || minMs === null || cv === null) {
      return [];
    }

    const noStops = minMs >= config.detector_params.min_moving_speed_ms;
    if (avgMs >= config.vehicle.min_avg_ms && cv <= config.vehicle.max_speed_cv && noStops) {
      return [
        makeSignal(
          this.code,
          config,
          { avg_ms: avgMs, speed_cv: cv, min_ms: minMs },
          { min_avg_ms: config.vehicle.min_avg_ms, max_speed_cv: config.vehicle.max_speed_cv },
        ),
      ];
    }
    return [];
  }
}

export class MockLocationDetector implements Detector {
  readonly code: SignalCode = 'MOCK_LOCATION';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (
      context.activity.mock_location === true ||
      context.activity.device?.mock_location === true
    ) {
      return [makeSignal(this.code, config, true, false)];
    }
    return [];
  }
}

export class SmoothTrackDetector implements Detector {
  readonly code: SignalCode = 'SMOOTH_TRACK';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (!context.track || context.activity.activity_type === 'treadmill') return [];
    const noise = context.analysis.lateral_noise_median_m;
    if (
      noise === null ||
      context.analysis.filtered_distance_m < config.detector_params.smooth_min_distance_m
    ) {
      return [];
    }
    if (noise < config.min_lateral_noise_m) {
      return [makeSignal(this.code, config, noise, config.min_lateral_noise_m)];
    }
    return [];
  }
}

export class StraightLineDetector implements Detector {
  readonly code: SignalCode = 'STRAIGHT_LINE';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (!context.track || context.activity.activity_type === 'treadmill') return [];
    const ratio = context.analysis.straightness_ratio;
    if (ratio === null || context.analysis.filtered_distance_m < config.straight_min_m) {
      return [];
    }
    if (ratio > config.max_straightness) {
      return [
        makeSignal(this.code, config, ratio, config.max_straightness, {
          distance_m: context.analysis.filtered_distance_m,
        }),
      ];
    }
    return [];
  }
}

export class RepeatedPointsDetector implements Detector {
  readonly code: SignalCode = 'REPEATED_POINTS';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (!context.track || context.activity.activity_type === 'treadmill') return [];
    const frac = context.analysis.repeat_fraction;
    if (frac !== null && frac > config.max_repeat_fraction) {
      return [makeSignal(this.code, config, frac, config.max_repeat_fraction)];
    }
    return [];
  }
}

export class DistanceMismatchDetector implements Detector {
  readonly code: SignalCode = 'DISTANCE_MISMATCH';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (context.activity.activity_type === 'treadmill') return [];
    const reported = context.activity.reported_distance_m;
    const computed = effectiveDistanceM(context);
    if (reported === undefined || reported === null || computed <= 0) return [];
    const diffPct = Math.round((Math.abs(reported - computed) / computed) * 100 * 100) / 100;
    if (diffPct > config.max_distance_diff_pct) {
      return [
        makeSignal(this.code, config, diffPct, config.max_distance_diff_pct, {
          reported_distance_m: reported,
          computed_distance_m: computed,
        }),
      ];
    }
    return [];
  }
}

export class OverlappingActivitiesDetector implements Detector {
  readonly code: SignalCode = 'OVERLAPPING_ACTIVITIES';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    const startA = Date.parse(context.activity.started_at);
    const endA = Date.parse(context.activity.ended_at);
    if (!Number.isFinite(startA) || !Number.isFinite(endA)) return [];

    for (const prior of context.recentAssessments) {
      if (prior.activity_id === context.activity.activity_id) continue;
      if (prior.owner_id !== context.activity.owner_id) continue;
      const startB = Date.parse(prior.started_at);
      const endB = Date.parse(prior.ended_at);
      if (!Number.isFinite(startB) || !Number.isFinite(endB)) continue;
      const overlapS = (Math.min(endA, endB) - Math.max(startA, startB)) / 1000;
      if (overlapS > config.overlap_s) {
        return [
          makeSignal(this.code, config, Math.round(overlapS), config.overlap_s, {
            conflicting_activity_id: prior.activity_id,
          }),
        ];
      }
    }
    return [];
  }
}

export class DuplicateActivityDetector implements Detector {
  readonly code: SignalCode = 'DUPLICATE_ACTIVITY';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    const startA = Date.parse(context.activity.started_at);
    const distA = effectiveDistanceM(context);
    if (!Number.isFinite(startA)) return [];
    const params = config.detector_params;

    for (const prior of context.recentAssessments) {
      if (prior.activity_id === context.activity.activity_id) continue;
      if (prior.owner_id !== context.activity.owner_id) continue;
      const startB = Date.parse(prior.started_at);
      if (!Number.isFinite(startB)) continue;
      const startDiffS = Math.abs(startA - startB) / 1000;
      if (startDiffS > params.duplicate_window_s) continue;
      const denom = Math.max(distA, prior.distance_m, 1);
      const distDiffPct = (Math.abs(distA - prior.distance_m) / denom) * 100;
      if (distDiffPct <= params.duplicate_distance_pct) {
        return [
          makeSignal(
            this.code,
            config,
            {
              start_diff_s: Math.round(startDiffS),
              dist_diff_pct: Math.round(distDiffPct * 100) / 100,
            },
            {
              max_window_s: params.duplicate_window_s,
              max_dist_pct: params.duplicate_distance_pct,
            },
            { duplicate_activity_id: prior.activity_id },
          ),
        ];
      }
    }
    return [];
  }
}

export class DuplicateTrackDetector implements Detector {
  readonly code: SignalCode = 'DUPLICATE_TRACK';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (context.activity.activity_type === 'treadmill' || !context.trackFingerprint) {
      return [];
    }
    const fp = context.trackFingerprint;
    const externalMatch = context.matchingTrackFingerprints.find(
      (m) => m.activity_id !== context.activity.activity_id,
    );
    const recentMatch = context.recentAssessments.find(
      (r) => r.activity_id !== context.activity.activity_id && r.track_fingerprint === fp,
    );
    const match = externalMatch ?? recentMatch;
    if (match) {
      return [
        makeSignal(this.code, config, fp, 'unique', {
          matching_activity_id: match.activity_id,
          matching_owner_id: match.owner_id,
        }),
      ];
    }
    return [];
  }
}

export class TreadmillManualDetector implements Detector {
  readonly code: SignalCode = 'TREADMILL_MANUAL';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (context.activity.activity_type !== 'treadmill') {
      return [];
    }
    if (context.activity.source === 'manual') {
      return [makeSignal(this.code, config, 'manual', 'non_manual')];
    }
    const steps = context.activity.steps;
    if (
      context.activity.source === 'console' &&
      (steps === undefined || steps === null || steps <= 0)
    ) {
      return [
        makeSignal(this.code, config, 'console_no_steps', 'sensor_or_steps', {
          source: 'console',
          steps: steps ?? null,
        }),
      ];
    }
    return [];
  }
}

export class TreadmillDailyCapDetector implements Detector {
  readonly code: SignalCode = 'TREADMILL_DAILY_CAP';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (context.activity.activity_type !== 'treadmill') return [];
    const targetDay = context.activity.started_at.slice(0, 10);
    const fromRecent =
      context.sameDayTreadmillDistanceM > 0
        ? context.sameDayTreadmillDistanceM
        : context.recentAssessments
            .filter(
              (r) =>
                r.activity_id !== context.activity.activity_id &&
                r.owner_id === context.activity.owner_id &&
                r.activity_type === 'treadmill' &&
                r.started_at.slice(0, 10) === targetDay &&
                r.final_outcome !== 'confirmed_suspicious',
            )
            .reduce((sum, r) => sum + r.distance_m, 0);

    const totalKm = Math.round(((fromRecent + context.activity.distance_m) / 1000) * 100) / 100;
    if (totalKm > config.treadmill_daily_max_km) {
      return [makeSignal(this.code, config, totalKm, config.treadmill_daily_max_km)];
    }
    return [];
  }
}

export class ImpossibleDurationDetector implements Detector {
  readonly code: SignalCode = 'IMPOSSIBLE_DURATION';
  readonly category = 'human_possibility' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    const params = config.detector_params;
    const distM = effectiveDistanceM(context);
    const durS = context.activity.duration_s;

    if (
      durS <= 0 ||
      (durS < params.min_duration_s && distM >= params.min_duration_high_distance_m)
    ) {
      return [
        makeSignal(
          this.code,
          config,
          { duration_s: durS, distance_m: distM },
          params.min_duration_s,
        ),
      ];
    }

    const reportedPace = context.activity.avg_pace_s_per_km;
    if (typeof reportedPace === 'number' && reportedPace > 0 && distM > 0) {
      const impliedDurationS = (distM / 1000) * reportedPace;
      const maxExpectedS = durS * (1 + params.duration_distance_tolerance_pct / 100);
      if (impliedDurationS > maxExpectedS) {
        return [
          makeSignal(this.code, config, Math.round(impliedDurationS), Math.round(maxExpectedS), {
            duration_s: durS,
            distance_m: distM,
          }),
        ];
      }
    }

    return [];
  }
}

export { computeActivityBest5kS };
