import { ProgressionConfig } from '../common/config/progression-config.types';
import { RatingType } from './rating';

export function computeTier(input: {
  rating: number;
  levelsClearedCount: number;
  type: RatingType;
  config: ProgressionConfig;
}): string {
  const tiers = [...input.config.tiers].sort((a, b) =>
    a.min_rating !== b.min_rating
      ? a.min_rating - b.min_rating
      : a.min_levels_cleared - b.min_levels_cleared,
  );

  let matchedIndex = 0;
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    if (input.rating >= t.min_rating && input.levelsClearedCount >= t.min_levels_cleared) {
      matchedIndex = i;
    }
  }

  if (input.type === 'walk') {
    const capIndex = tiers.findIndex((t) => t.name === input.config.walk_tier_cap);
    if (capIndex >= 0 && matchedIndex > capIndex) {
      matchedIndex = capIndex;
    }
  }

  return tiers[matchedIndex].name;
}
