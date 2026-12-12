import { RatingConfig } from '../common/config/progression-config.types';

export type RatingType = 'run' | 'walk';

export const DEFAULT_MIN_RATING = 400;
export const DEFAULT_MAX_RATING = 2600;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function resolveReferencePace(
  config: RatingConfig,
  type: RatingType,
  distanceM: number,
): number {
  const bands = config.reference_pace_bands?.[type];
  if (bands && bands.length > 0) {
    const sorted = [...bands].sort((a, b) => {
      const am = a.max_distance_m ?? Number.POSITIVE_INFINITY;
      const bm = b.max_distance_m ?? Number.POSITIVE_INFINITY;
      return am - bm;
    });
    for (const band of sorted) {
      if (band.max_distance_m === null || distanceM <= band.max_distance_m) {
        return band.reference_pace;
      }
    }
    return sorted[sorted.length - 1].reference_pace;
  }

  return typeof config.reference_pace === 'number'
    ? config.reference_pace
    : config.reference_pace[type];
}

export function computeActivityRatingDelta(input: {
  rating: number;
  type: RatingType;
  distanceM: number;
  durationS: number;
  avgPaceSPerKm: number;
  config: RatingConfig;
}): { perf: number; delta: number; newRating: number } {
  const minR = input.config.min_rating ?? DEFAULT_MIN_RATING;
  const maxR = input.config.max_rating ?? DEFAULT_MAX_RATING;
  const distanceKm = input.distanceM / 1000;
  const pace =
    input.avgPaceSPerKm > 0
      ? input.avgPaceSPerKm
      : distanceKm > 0 && input.durationS > 0
        ? input.durationS / distanceKm
        : 0;

  if (distanceKm <= 0 || pace <= 0) {
    const clampedCurrent = clamp(input.rating, minR, maxR);
    return { perf: clampedCurrent, delta: 0, newRating: clampedCurrent };
  }

  const refPace = resolveReferencePace(input.config, input.type, input.distanceM);
  const perf = clamp(
    input.config.start_rating + input.config.k * Math.log(refPace / pace),
    minR,
    maxR,
  );
  const rawDelta = Math.round(
    input.config.alpha * Math.min(distanceKm / 5, 1) * (perf - input.rating),
  );
  const boundedDelta = clamp(rawDelta, -input.config.max_drop, input.config.max_gain);
  const newRating = clamp(input.rating + boundedDelta, minR, maxR);
  return {
    perf,
    delta: newRating - input.rating,
    newRating,
  };
}

export interface RaceParticipantInput {
  userId: string;
  rank: number;
  tied: boolean;
  rating: number;
}

export interface RaceParticipantEloResult {
  userId: string;
  ratingBefore: number;
  ratingAfter: number;
  delta: number;
}

export function computeRaceEloDeltas(
  participants: RaceParticipantInput[],
  raceK: number,
  minRating = DEFAULT_MIN_RATING,
  maxRating = DEFAULT_MAX_RATING,
): RaceParticipantEloResult[] {
  const n = participants.length;
  if (n === 0) {
    return [];
  }
  if (n === 1) {
    const r = clamp(participants[0].rating, minRating, maxRating);
    return [
      {
        userId: participants[0].userId,
        ratingBefore: participants[0].rating,
        ratingAfter: r,
        delta: r - participants[0].rating,
      },
    ];
  }

  const scale = raceK / (n - 1);
  return participants.map((player, i) => {
    let scoreDiffSum = 0;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const opp = participants[j];
      const actual = player.rank < opp.rank ? 1 : player.rank > opp.rank ? 0 : 0.5;
      const expected = 1 / (1 + Math.pow(10, (opp.rating - player.rating) / 400));
      scoreDiffSum += actual - expected;
    }

    const rawDelta = Math.round(scale * scoreDiffSum);
    const ratingAfter = clamp(player.rating + rawDelta, minRating, maxRating);
    return {
      userId: player.userId,
      ratingBefore: player.rating,
      ratingAfter,
      delta: ratingAfter - player.rating,
    };
  });
}
