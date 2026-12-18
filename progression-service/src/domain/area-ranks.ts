import { AreaScopeConfig } from '../common/config/progression-config.types';
import { RatingType } from './rating';

export const LEADERBOARD_SCOPES = ['global', 'distance_10k', 'city', 'state', 'country'] as const;

export type LeaderboardScope = (typeof LEADERBOARD_SCOPES)[number];

export interface AreaLocation {
  city: string;
  state: string;
  country: string;
}

export const DEFAULT_AREA_SCOPES: ReadonlyArray<AreaScopeConfig> = [
  { scope: 'city', label: 'City', order: 1, enabled: true },
  { scope: 'state', label: 'State', order: 2, enabled: true },
  { scope: 'country', label: 'Country', order: 3, enabled: true },
  { scope: 'distance_10k', label: '10K Distance', order: 4, enabled: true },
];

export function normalizeCountryCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function normalizeAreaSegment(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function buildScopeKey(scope: LeaderboardScope, area?: AreaLocation | null): string | null {
  switch (scope) {
    case 'global':
      return 'global';
    case 'distance_10k':
      return '10k';
    case 'country': {
      if (!area?.country) return null;
      return normalizeCountryCode(area.country);
    }
    case 'state': {
      if (!area?.country || !area?.state) return null;
      return `${normalizeCountryCode(area.country)}:${normalizeAreaSegment(area.state).toLowerCase()}`;
    }
    case 'city': {
      if (!area?.country || !area?.state || !area?.city) return null;
      return `${normalizeCountryCode(area.country)}:${normalizeAreaSegment(area.state).toLowerCase()}:${normalizeAreaSegment(area.city).toLowerCase()}`;
    }
  }
}

export function computeRankDelta(
  previousRank: number | null | undefined,
  currentRank: number | null,
): number | null {
  if (currentRank === null || previousRank === null || previousRank === undefined) {
    return null;
  }
  return previousRank - currentRank;
}

export function formatAreaRankCaption(
  rank: number | null,
  total: number,
  mode: RatingType,
): string {
  const nounSingular = mode === 'walk' ? 'walker' : 'runner';
  const nounPlural = mode === 'walk' ? 'walkers' : 'runners';
  if (rank === null) {
    return total > 0 ? `Unrated (${total} ${total === 1 ? nounSingular : nounPlural})` : 'Unrated';
  }
  return `of ${total} ${total === 1 ? nounSingular : nounPlural}`;
}

export function resolveEnabledAreaScopes(
  configured?: ReadonlyArray<AreaScopeConfig> | null,
): AreaScopeConfig[] {
  const source = configured && configured.length > 0 ? configured : DEFAULT_AREA_SCOPES;
  return [...source]
    .filter((s) => s.enabled)
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.scope.localeCompare(b.scope)));
}

/**
 * Computes best verified 10 km time (in seconds) from splits when >= 10 splits exist,
 * or scaled duration when distance_m >= 10000 and splits are absent/shorter.
 */
export function computeVerified10kSeconds(input: {
  distanceM: number;
  durationS: number;
  splits?: readonly number[];
}): number | null {
  if (input.distanceM < 10000) {
    return null;
  }
  if (Array.isArray(input.splits) && input.splits.length >= 10) {
    let minWindow = Number.POSITIVE_INFINITY;
    let rolling = 0;
    for (let i = 0; i < input.splits.length; i++) {
      rolling += input.splits[i];
      if (i >= 10) {
        rolling -= input.splits[i - 10];
      }
      if (i >= 9 && rolling > 0 && rolling < minWindow) {
        minWindow = rolling;
      }
    }
    if (Number.isFinite(minWindow)) {
      return Math.round(minWindow);
    }
  }
  if (input.durationS > 0 && input.distanceM > 0) {
    return Math.max(1, Math.round((input.durationS * 10000) / input.distanceM));
  }
  return null;
}

export interface LeaderboardCursorPayload {
  mode: RatingType;
  scope: LeaderboardScope;
  scopeKey: string;
  sortScore: number;
  achievedAt: string;
  userId: string;
  offset: number;
}

export function encodeLeaderboardCursor(payload: LeaderboardCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeLeaderboardCursor(raw: string): LeaderboardCursorPayload | null {
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as Partial<LeaderboardCursorPayload>;
    if (
      (parsed.mode !== 'run' && parsed.mode !== 'walk') ||
      !LEADERBOARD_SCOPES.includes(parsed.scope as LeaderboardScope) ||
      typeof parsed.scopeKey !== 'string' ||
      typeof parsed.sortScore !== 'number' ||
      !Number.isFinite(parsed.sortScore) ||
      typeof parsed.achievedAt !== 'string' ||
      Number.isNaN(Date.parse(parsed.achievedAt)) ||
      typeof parsed.userId !== 'string' ||
      !parsed.userId ||
      typeof parsed.offset !== 'number' ||
      !Number.isInteger(parsed.offset) ||
      parsed.offset < 0
    ) {
      return null;
    }
    return parsed as LeaderboardCursorPayload;
  } catch {
    return null;
  }
}
