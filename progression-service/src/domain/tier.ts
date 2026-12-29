import { ProgressionConfig, TierConfig } from '../common/config/progression-config.types';
import { clamp, RatingType } from './rating';

export interface TierSummaryDto {
  id: string;
  name: string;
  order: number;
}

export interface NextTierDto {
  id: string;
  name: string;
  minElo: number;
}

export interface TierProgressDetails {
  elo: number;
  tier: TierSummaryDto;
  nextTier: NextTierDto | null;
  eloToNextTier: number;
  tierProgressPct: number;
  requiresLevelsForNextTier: boolean;
  requiredLevelForNextTier: number | null;
}

export function formatTierLabel(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return trimmed;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function sortTiers(tiers: readonly TierConfig[]): TierConfig[] {
  return [...tiers].sort((a, b) =>
    a.min_rating !== b.min_rating
      ? a.min_rating - b.min_rating
      : a.min_levels_cleared - b.min_levels_cleared,
  );
}

export function computeTier(input: {
  rating: number;
  levelsClearedCount: number;
  type: RatingType;
  config: ProgressionConfig;
}): string {
  return computeTierDetails(input).tier.id;
}

export function computeTierDetails(input: {
  rating: number;
  levelsClearedCount: number;
  type: RatingType;
  config: ProgressionConfig;
}): TierProgressDetails {
  const tiers = sortTiers(input.config.tiers);
  let maxAllowedIndex = tiers.length - 1;
  if (input.type === 'walk') {
    const capIndex = tiers.findIndex((t) => t.name === input.config.walk_tier_cap);
    if (capIndex >= 0) {
      maxAllowedIndex = capIndex;
    }
  }

  let matchedIndex = 0;
  for (let i = 0; i <= maxAllowedIndex; i++) {
    const t = tiers[i];
    if (input.rating >= t.min_rating && input.levelsClearedCount >= t.min_levels_cleared) {
      matchedIndex = i;
    }
  }

  const current = tiers[matchedIndex];
  const next = matchedIndex < maxAllowedIndex ? tiers[matchedIndex + 1] : null;

  if (!next) {
    return {
      elo: input.rating,
      tier: {
        id: current.name,
        name: formatTierLabel(current.name),
        order: matchedIndex + 1,
      },
      nextTier: null,
      eloToNextTier: 0,
      tierProgressPct: 100,
      requiresLevelsForNextTier: false,
      requiredLevelForNextTier: null,
    };
  }

  const eloToNextTier = Math.max(0, Math.ceil(next.min_rating - input.rating));
  const span = next.min_rating - current.min_rating;
  const tierProgressPct =
    span <= 0 ? 100 : Math.round(clamp(((input.rating - current.min_rating) / span) * 100, 0, 100));

  const requiredLevel = next.min_levels_cleared > 0 ? next.min_levels_cleared : null;
  const requiresLevelsForNextTier = input.levelsClearedCount < next.min_levels_cleared;

  return {
    elo: input.rating,
    tier: {
      id: current.name,
      name: formatTierLabel(current.name),
      order: matchedIndex + 1,
    },
    nextTier: {
      id: next.name,
      name: formatTierLabel(next.name),
      minElo: next.min_rating,
    },
    eloToNextTier,
    tierProgressPct,
    requiresLevelsForNextTier,
    requiredLevelForNextTier: requiredLevel,
  };
}
