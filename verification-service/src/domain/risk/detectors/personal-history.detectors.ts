import { RiskConfig, SignalCode } from '../../../common/config/risk-config.types';
import { computeActivityBest5kS, findPaceBand, resolvePaceSPerKm } from '../baseline';
import { Detector, DetectorContext, RiskSignal } from '../types';

function makePersonalSignal(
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

export class BaselineDeviationDetector implements Detector {
  readonly code: SignalCode = 'BASELINE_DEVIATION';
  readonly category = 'personal_history' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    const baseline = context.baseline;
    if (!baseline || baseline.runs_count === 0) {
      return [];
    }

    const pace =
      context.track && context.analysis.avg_pace_s_per_km !== null
        ? context.analysis.avg_pace_s_per_km
        : resolvePaceSPerKm(context.activity);

    if (baseline.avg_pace_s_per_km !== null && baseline.avg_pace_s_per_km > 0 && pace !== null) {
      const improvementPct =
        ((baseline.avg_pace_s_per_km - pace) / baseline.avg_pace_s_per_km) * 100;
      if (improvementPct > config.baseline_pace_improvement_pct) {
        return [
          makePersonalSignal(
            this.code,
            config,
            Math.round(improvementPct * 100) / 100,
            config.baseline_pace_improvement_pct,
            {
              reason: 'pace_improvement',
              baseline_pace_s_per_km: baseline.avg_pace_s_per_km,
              current_pace_s_per_km: pace,
            },
          ),
        ];
      }
    }

    const best5k = computeActivityBest5kS(context.activity);
    if (baseline.best_5k_s !== null && baseline.best_5k_s > 0 && best5k !== null) {
      const best5kImpPct = ((baseline.best_5k_s - best5k) / baseline.best_5k_s) * 100;
      if (best5kImpPct > config.best_5k_improvement_pct) {
        return [
          makePersonalSignal(
            this.code,
            config,
            Math.round(best5kImpPct * 100) / 100,
            config.best_5k_improvement_pct,
            {
              reason: 'best_5k_improvement',
              baseline_best_5k_s: baseline.best_5k_s,
              current_best_5k_s: best5k,
            },
          ),
        ];
      }
    }

    return [];
  }
}

export class WeeklyJumpDetector implements Detector {
  readonly code: SignalCode = 'WEEKLY_JUMP';
  readonly category = 'personal_history' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    const fourWeekAvg = context.fourWeekAvgWeeklyKm ?? context.baseline?.weekly_km ?? null;
    const minBase = config.detector_params.weekly_jump_min_base_km;
    if (fourWeekAvg === null || fourWeekAvg < minBase) {
      return [];
    }

    const distKm =
      (context.track ? context.analysis.filtered_distance_m : context.activity.distance_m) / 1000;
    const thisWeekKm = Math.round((context.currentWeekPriorKm + distKm) * 100) / 100;
    const capKm = Math.round(fourWeekAvg * config.weekly_jump_factor * 100) / 100;
    if (thisWeekKm > capKm) {
      return [
        makePersonalSignal(this.code, config, thisWeekKm, capKm, {
          four_week_avg_km: fourWeekAvg,
          weekly_jump_factor: config.weekly_jump_factor,
        }),
      ];
    }
    return [];
  }
}

export class NewAccountEliteDetector implements Detector {
  readonly code: SignalCode = 'NEW_ACCOUNT_ELITE';
  readonly category = 'personal_history' as const;

  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[] {
    if (context.activity.activity_type !== 'run') return [];
    const maxActivities = config.detector_params.new_account_max_activities;
    if (context.totalUserActivities >= maxActivities) {
      return [];
    }

    const distM = context.track
      ? context.analysis.filtered_distance_m
      : context.activity.distance_m;
    const pace =
      context.track && context.analysis.avg_pace_s_per_km !== null
        ? context.analysis.avg_pace_s_per_km
        : resolvePaceSPerKm(context.activity);
    if (distM <= 0 || pace === null || pace <= 0) return [];

    const band = findPaceBand(distM, config);
    if (pace < band.elite) {
      return [
        makePersonalSignal(this.code, config, pace, band.elite, {
          prior_activities: context.totalUserActivities,
          max_new_account_activities: maxActivities,
        }),
      ];
    }
    return [];
  }
}
