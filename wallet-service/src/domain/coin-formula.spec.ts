import * as fs from 'fs';
import * as path from 'path';
import * as fc from 'fast-check';
import { CoinConfig, TierName } from '../common/config/wallet-config.types';
import { ActivityType, computeCoins } from './coin-formula';

const defaultConfig = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../config/coin-config.json'), 'utf-8'),
) as CoinConfig;

describe('computeCoins', () => {
  it('computes base coins for run, walk, and treadmill with immature baseline', () => {
    const runResult = computeCoins({
      type: 'run',
      distance_m: 5000,
      duration_s: 1500,
      baseline: { runs_count: 2, avg_pace_s_per_km: 350 },
      tier: 'newbie',
      config: defaultConfig,
    });
    expect(runResult.coins).toBe(40);
    expect(runResult.factors.reason).toBe('computed');
    expect(runResult.factors.speed_factor).toBe(1);
    expect(runResult.factors.tier_multiplier).toBe(1);

    const walkResult = computeCoins({
      type: 'walk',
      distance_m: 2000,
      duration_s: 1400,
      tier: 'newbie',
      config: defaultConfig,
    });
    expect(walkResult.coins).toBe(10);

    const treadmillResult = computeCoins({
      type: 'treadmill',
      distance_m: 5000,
      duration_s: 1500,
      baseline: { runs_count: 10, avg_pace_s_per_km: 400 },
      tier: 'grandmaster',
      config: defaultConfig,
    });
    expect(treadmillResult.coins).toBe(20);
    expect(treadmillResult.factors.speed_factor).toBe(1);
    expect(treadmillResult.factors.tier_multiplier).toBe(1);
    expect(treadmillResult.factors.tier).toBe('treadmill_default');
  });

  it('applies clamped speed factor and tier multiplier when baseline is mature', () => {
    // Baseline 300 s/km, current 240 s/km -> ratio = 1.25 -> speed_factor = 1.25
    // 4 km run * 8 = 32 * 1.25 = 40 * 1.2 (expert) = 48
    const faster = computeCoins({
      type: 'run',
      distance_m: 4000,
      duration_s: 960,
      avg_pace_s_per_km: 240,
      baseline: { runs_count: 3, avg_pace_s_per_km: 300 },
      tier: 'expert',
      config: defaultConfig,
    });
    expect(faster.factors.speed_factor).toBeCloseTo(1.25, 6);
    expect(faster.factors.tier_multiplier).toBe(1.2);
    expect(faster.coins).toBe(48);

    // Extremely fast -> clamped to max_factor 1.5
    const clampedFast = computeCoins({
      type: 'run',
      distance_m: 1000,
      duration_s: 100,
      avg_pace_s_per_km: 100,
      baseline: { runs_count: 5, avg_pace_s_per_km: 300 },
      tier: 'newbie',
      config: defaultConfig,
    });
    expect(clampedFast.factors.speed_factor).toBe(1.5);
    expect(clampedFast.coins).toBe(12);

    // Extremely slow -> clamped to min_factor 0.8
    const clampedSlow = computeCoins({
      type: 'run',
      distance_m: 1000,
      duration_s: 900,
      avg_pace_s_per_km: 900,
      baseline: { runs_count: 5, avg_pace_s_per_km: 300 },
      tier: 'newbie',
      config: defaultConfig,
    });
    expect(clampedSlow.factors.speed_factor).toBe(0.8);
    expect(clampedSlow.coins).toBe(6);
  });

  it('returns 0 with reason below_min_distance when distance_m < min_distance_m', () => {
    const warn = jest.fn();
    const res = computeCoins({
      type: 'run',
      distance_m: 99,
      duration_s: 30,
      config: defaultConfig,
      logger: { warn },
    });
    expect(res.coins).toBe(0);
    expect(res.factors.reason).toBe('below_min_distance');
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns 0 when raw coins round down to 0 (e.g. 100m treadmill)', () => {
    const res = computeCoins({
      type: 'treadmill',
      distance_m: 100,
      duration_s: 30,
      config: defaultConfig,
    });
    expect(res.coins).toBe(0);
    expect(res.factors.reason).toBe('computed');
  });

  it('returns 0 with invalid_input and logs warning without throwing or clamping when duration_s <= 0 or distance_m <= 0', () => {
    for (const bad of [
      { distance_m: 0, duration_s: 100 },
      { distance_m: -500, duration_s: 100 },
      { distance_m: 1000, duration_s: 0 },
      { distance_m: 1000, duration_s: -10 },
      { distance_m: Number.NaN, duration_s: 100 },
      { distance_m: 1000, duration_s: Number.POSITIVE_INFINITY },
    ]) {
      const warn = jest.fn();
      const res = computeCoins({
        type: 'run',
        distance_m: bad.distance_m,
        duration_s: bad.duration_s,
        config: defaultConfig,
        logger: { warn },
      });
      expect(res.coins).toBe(0);
      expect(res.factors.reason).toBe('invalid_input');
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });

  it('caps coins at max_coins_per_activity and defaults unknown tier to newbie', () => {
    const res = computeCoins({
      type: 'run',
      distance_m: 500_000,
      duration_s: 100_000,
      tier: 'unknown_tier',
      config: defaultConfig,
    });
    expect(res.coins).toBe(defaultConfig.max_coins_per_activity);
    expect(res.factors.capped_by_max).toBe(true);
    expect(res.factors.tier).toBe('newbie');
    expect(res.factors.tier_multiplier).toBe(1);
  });

  describe('property-based invariants', () => {
    const activityTypeArb = fc.constantFrom<ActivityType>('run', 'walk', 'treadmill');
    const tierArb = fc.constantFrom<TierName>(
      'newbie',
      'pupil',
      'specialist',
      'expert',
      'master',
      'grandmaster',
    );

    it('always returns an integer in [0, max_coins_per_activity] and never throws', () => {
      fc.assert(
        fc.property(
          activityTypeArb,
          fc.double({ min: -1000, max: 500_000 }),
          fc.double({ min: -1000, max: 500_000 }),
          fc.option(fc.double({ min: -100, max: 5000 }), { nil: null }),
          fc.option(
            fc.record({
              runs_count: fc.integer({ min: 0, max: 100 }),
              avg_pace_s_per_km: fc.option(
                fc.double({ min: 60, max: 2000, noNaN: true, noDefaultInfinity: true }),
                { nil: null },
              ),
            }),
            { nil: null },
          ),
          tierArb,
          (type, distance_m, duration_s, avg_pace_s_per_km, baseline, tier) => {
            const warn = jest.fn();
            const res = computeCoins({
              type,
              distance_m,
              duration_s,
              avg_pace_s_per_km,
              baseline,
              tier,
              config: defaultConfig,
              logger: { warn },
            });

            expect(Number.isInteger(res.coins)).toBe(true);
            expect(res.coins).toBeGreaterThanOrEqual(0);
            expect(res.coins).toBeLessThanOrEqual(defaultConfig.max_coins_per_activity);

            if (
              !Number.isFinite(distance_m) ||
              !Number.isFinite(duration_s) ||
              distance_m <= 0 ||
              duration_s <= 0
            ) {
              expect(res.coins).toBe(0);
              expect(res.factors.reason).toBe('invalid_input');
              expect(warn).toHaveBeenCalledTimes(1);
            }
          },
        ),
      );
    });

    it('is monotonic in distance_m when pace, baseline, and tier are held constant', () => {
      fc.assert(
        fc.property(
          activityTypeArb,
          fc.integer({ min: 1, max: 100_000 }),
          fc.integer({ min: 0, max: 100_000 }),
          fc.integer({ min: 100, max: 10_000 }),
          fc.double({ min: 120, max: 1200, noNaN: true, noDefaultInfinity: true }),
          tierArb,
          (type, d1, extra, duration_s, pace, tier) => {
            const d2 = d1 + extra;
            const baseline = { runs_count: 5, avg_pace_s_per_km: 320 };
            const r1 = computeCoins({
              type,
              distance_m: d1,
              duration_s,
              avg_pace_s_per_km: pace,
              baseline,
              tier,
              config: defaultConfig,
            });
            const r2 = computeCoins({
              type,
              distance_m: d2,
              duration_s,
              avg_pace_s_per_km: pace,
              baseline,
              tier,
              config: defaultConfig,
            });
            expect(r2.coins).toBeGreaterThanOrEqual(r1.coins);
          },
        ),
      );
    });

    it('keeps speed_factor within [min_factor, max_factor] for mature baselines', () => {
      fc.assert(
        fc.property(
          fc.constantFrom<ActivityType>('run', 'walk'),
          fc.integer({ min: 100, max: 50_000 }),
          fc.integer({ min: 30, max: 20_000 }),
          fc.integer({ min: 0, max: 20 }),
          fc.double({ min: 60, max: 2000, noNaN: true, noDefaultInfinity: true }),
          (type, distance_m, duration_s, runs_count, basePace) => {
            const res = computeCoins({
              type,
              distance_m,
              duration_s,
              baseline: { runs_count, avg_pace_s_per_km: basePace },
              config: defaultConfig,
            });
            if (runs_count >= defaultConfig.speed.mature_runs) {
              expect(res.factors.speed_factor).toBeGreaterThanOrEqual(
                defaultConfig.speed.min_factor,
              );
              expect(res.factors.speed_factor).toBeLessThanOrEqual(defaultConfig.speed.max_factor);
            } else {
              expect(res.factors.speed_factor).toBe(1);
            }
          },
        ),
      );
    });
  });
});
