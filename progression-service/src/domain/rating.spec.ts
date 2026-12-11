import { RatingConfig } from '../common/config/progression-config.types';
import { computeActivityRatingDelta, computeRaceEloDeltas, resolveReferencePace } from './rating';

const ratingConfig: RatingConfig = {
  start_rating: 1200,
  k: 250,
  reference_pace: { run: 360, walk: 720 },
  reference_pace_bands: {
    run: [
      { max_distance_m: 3000, reference_pace: 330 },
      { max_distance_m: 10000, reference_pace: 360 },
      { max_distance_m: null, reference_pace: 390 },
    ],
    walk: [
      { max_distance_m: 3000, reference_pace: 690 },
      { max_distance_m: null, reference_pace: 720 },
    ],
  },
  alpha: 0.25,
  max_drop: 50,
  max_gain: 75,
  race_k: 32,
  min_rating: 400,
  max_rating: 2600,
};

describe('rating domain', () => {
  it('resolves reference pace from distance bands and scalar fallback', () => {
    expect(resolveReferencePace(ratingConfig, 'run', 2000)).toBe(330);
    expect(resolveReferencePace(ratingConfig, 'run', 5000)).toBe(360);
    expect(resolveReferencePace(ratingConfig, 'run', 15000)).toBe(390);
    expect(resolveReferencePace(ratingConfig, 'walk', 2500)).toBe(690);
    expect(resolveReferencePace(ratingConfig, 'walk', 5000)).toBe(720);

    const flatConfig: RatingConfig = {
      ...ratingConfig,
      reference_pace_bands: undefined,
      reference_pace: 400,
    };
    expect(resolveReferencePace(flatConfig, 'run', 5000)).toBe(400);
  });

  it('is monotonic in speed and clamps perf, delta, and rating within bounds', () => {
    const slow = computeActivityRatingDelta({
      rating: 1200,
      type: 'run',
      distanceM: 5000,
      durationS: 2500,
      avgPaceSPerKm: 500,
      config: ratingConfig,
    });
    const medium = computeActivityRatingDelta({
      rating: 1200,
      type: 'run',
      distanceM: 5000,
      durationS: 1800,
      avgPaceSPerKm: 360,
      config: ratingConfig,
    });
    const fast = computeActivityRatingDelta({
      rating: 1200,
      type: 'run',
      distanceM: 5000,
      durationS: 1200,
      avgPaceSPerKm: 240,
      config: ratingConfig,
    });

    expect(slow.perf).toBeLessThan(medium.perf);
    expect(medium.perf).toBeLessThan(fast.perf);
    expect(slow.delta).toBeLessThan(medium.delta);
    expect(medium.delta).toBeLessThan(fast.delta);

    // Clamps extreme fast pace at perf <= 2600 and delta <= +max_gain
    const extremeFast = computeActivityRatingDelta({
      rating: 1200,
      type: 'run',
      distanceM: 10000,
      durationS: 10,
      avgPaceSPerKm: 1,
      config: ratingConfig,
    });
    expect(extremeFast.perf).toBe(2600);
    expect(extremeFast.delta).toBe(75);
    expect(extremeFast.newRating).toBe(1275);

    // Clamps extreme slow pace at perf >= 400 and delta >= -max_drop
    const extremeSlow = computeActivityRatingDelta({
      rating: 1200,
      type: 'run',
      distanceM: 10000,
      durationS: 100000,
      avgPaceSPerKm: 10000,
      config: ratingConfig,
    });
    expect(extremeSlow.perf).toBe(400);
    expect(extremeSlow.delta).toBe(-50);
    expect(extremeSlow.newRating).toBe(1150);

    // Clamps rating floor at 400 and ceiling at 2600
    const floor = computeActivityRatingDelta({
      rating: 400,
      type: 'run',
      distanceM: 5000,
      durationS: 50000,
      avgPaceSPerKm: 10000,
      config: ratingConfig,
    });
    expect(floor.newRating).toBe(400);

    const ceiling = computeActivityRatingDelta({
      rating: 2595,
      type: 'run',
      distanceM: 5000,
      durationS: 10,
      avgPaceSPerKm: 1,
      config: { ...ratingConfig, alpha: 1 },
    });
    expect(ceiling.newRating).toBe(2600);
    expect(ceiling.delta).toBe(5);

    // Zero distance returns 0 delta
    expect(
      computeActivityRatingDelta({
        rating: 1200,
        type: 'run',
        distanceM: 0,
        durationS: 0,
        avgPaceSPerKm: 0,
        config: ratingConfig,
      }),
    ).toEqual({ perf: 1200, delta: 0, newRating: 1200 });
  });

  it('computes multiplayer race Elo with ties counting half and clamps to [400, 2600]', () => {
    // 2 players equal rating: winner gains +16, loser loses -16
    const twoPlayer = computeRaceEloDeltas(
      [
        { userId: 'u_1', rank: 1, tied: false, rating: 1200 },
        { userId: 'u_2', rank: 2, tied: false, rating: 1200 },
      ],
      32,
    );
    expect(twoPlayer[0].delta).toBe(16);
    expect(twoPlayer[1].delta).toBe(-16);

    // Tied equal-rating players get 0 delta
    const tiedEqual = computeRaceEloDeltas(
      [
        { userId: 'u_1', rank: 1, tied: true, rating: 1200 },
        { userId: 'u_2', rank: 1, tied: true, rating: 1200 },
      ],
      32,
    );
    expect(tiedEqual[0].delta).toBe(0);
    expect(tiedEqual[1].delta).toBe(0);

    // Higher-rated player tying lower-rated player loses rating, lower-rated gains
    const tiedUnequal = computeRaceEloDeltas(
      [
        { userId: 'u_high', rank: 1, tied: true, rating: 1500 },
        { userId: 'u_low', rank: 1, tied: true, rating: 1200 },
      ],
      32,
    );
    expect(tiedUnequal[0].delta).toBeLessThan(0);
    expect(tiedUnequal[1].delta).toBeGreaterThan(0);
    expect(tiedUnequal[0].delta + tiedUnequal[1].delta).toBe(0);

    // Single signed-in user gets 0 delta
    expect(
      computeRaceEloDeltas([{ userId: 'u_solo', rank: 1, tied: false, rating: 1200 }], 32),
    ).toEqual([{ userId: 'u_solo', ratingBefore: 1200, ratingAfter: 1200, delta: 0 }]);
  });
});
