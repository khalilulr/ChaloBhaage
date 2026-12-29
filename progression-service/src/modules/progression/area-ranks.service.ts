import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { AreaScopeConfig } from '../../common/config/progression-config.types';
import { AppException } from '../../common/errors/app.exception';
import {
  AreaLocation,
  buildScopeKey,
  computeRankDelta,
  computeTier,
  decodeLeaderboardCursor,
  encodeLeaderboardCursor,
  formatAreaRankCaption,
  LeaderboardScope,
  normalizeAreaSegment,
  normalizeCountryCode,
  RatingType,
  resolveEnabledAreaScopes,
  toUtcDateString,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { IdentityLookupService } from './identity-lookup.service';
import { RankCacheService } from './rank-cache.service';

export interface AreaRankItemDto {
  scope: string;
  label: string;
  rank: number | null;
  total: number;
  delta: number | null;
  caption: string;
}

export interface AreaRanksSummaryDto {
  enabled: boolean;
  items: AreaRankItemDto[];
}

export interface UpdateAreaRanksInput {
  enabled: boolean;
  area?: {
    city: string;
    state: string;
    country: string;
  } | null;
}

export interface LeaderboardQueryInput {
  mode?: RatingType;
  type?: RatingType;
  scope?: LeaderboardScope;
  cursor?: string;
  limit?: number;
}

const SCOPE_LABELS_FALLBACK: Record<LeaderboardScope, string> = {
  global: 'Global',
  distance_10k: '10K Distance',
  city: 'City',
  state: 'State',
  country: 'Country',
};

@Injectable()
export class AreaRanksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly configCache: ConfigCacheService,
    private readonly appConfig: AppConfig,
    private readonly rankCache: RankCacheService,
    private readonly identityLookup: IdentityLookupService,
  ) {}

  async getConfiguredScopes(): Promise<AreaScopeConfig[]> {
    if (this.prisma.areaScope?.findMany) {
      const rows = await this.prisma.areaScope.findMany({
        orderBy: [{ display_order: 'asc' }, { scope: 'asc' }],
      });
      if (rows.length > 0) {
        return rows
          .filter((r) => r.enabled)
          .map((r) => ({
            scope: r.scope,
            label: r.label,
            order: r.display_order,
            enabled: r.enabled,
          }));
      }
    }
    return resolveEnabledAreaScopes(this.configCache.getSnapshot().area_scopes);
  }

  private async getScopeLabel(scope: LeaderboardScope): Promise<string> {
    if (this.prisma.areaScope?.findUnique) {
      const row = await this.prisma.areaScope.findUnique({ where: { scope } });
      if (row) {
        return row.label;
      }
    }
    const configured = this.configCache.getSnapshot().area_scopes?.find((s) => s.scope === scope);
    return configured?.label ?? SCOPE_LABELS_FALLBACK[scope];
  }

  private isUserBlocked(
    blockRow: { blocked: boolean; blocked_until: Date | null } | null,
    now: Date,
  ): boolean {
    if (!blockRow || !blockRow.blocked) {
      return false;
    }
    return blockRow.blocked_until === null || blockRow.blocked_until.getTime() > now.getTime();
  }

  async syncUserRankingsInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    now = new Date(),
  ): Promise<void> {
    if (!tx.leaderboardRanking || !tx.userArea) {
      return;
    }

    const [blockRow, stats, ratings, userArea] = await Promise.all([
      tx.levelsBlockCache.findUnique({ where: { user_id: userId } }),
      tx.userStats.findUnique({ where: { user_id: userId } }),
      tx.rating.findMany({ where: { user_id: userId } }),
      tx.userArea.findUnique({ where: { user_id: userId } }),
    ]);

    if (this.isUserBlocked(blockRow, now)) {
      await tx.leaderboardRanking.deleteMany({ where: { user_id: userId } });
      return;
    }

    const hasArea =
      Boolean(userArea?.consent_enabled) &&
      Boolean(userArea?.city) &&
      Boolean(userArea?.state) &&
      Boolean(userArea?.country);
    const area: AreaLocation | null = hasArea
      ? {
          city: userArea!.city!,
          state: userArea!.state!,
          country: userArea!.country!,
        }
      : null;

    const snapshot = this.configCache.getSnapshot();
    const modes: RatingType[] = ['run', 'walk'];

    for (const mode of modes) {
      const ratingRow = ratings.find((r) => r.type === mode);
      const verifiedCount = mode === 'run' ? (stats?.runs ?? 0) : (stats?.walks ?? 0);
      const hasRaceRank = mode === 'run' && (stats?.races_finished ?? 0) > 0 && Boolean(ratingRow);
      if (verifiedCount <= 0 && !hasRaceRank) {
        await tx.leaderboardRanking.deleteMany({ where: { user_id: userId, mode } });
        continue;
      }

      const elo = ratingRow?.rating ?? snapshot.rating.start_rating;
      const tier =
        ratingRow?.tier ??
        computeTier({
          rating: elo,
          levelsClearedCount: 0,
          type: mode,
          config: snapshot,
        });
      const achievedAt = ratingRow?.achieved_at ?? ratingRow?.updated_at ?? now;

      await this.upsertRankingRow(tx, {
        mode,
        scope: 'global',
        scopeKey: 'global',
        userId,
        elo,
        sortScore: elo,
        metricValue: null,
        tier,
        achievedAt,
        now,
      });

      const best10kS =
        mode === 'run' ? (stats?.best_10k_s ?? null) : (stats?.best_10k_walk_s ?? null);
      const best10kAt =
        mode === 'run'
          ? (stats?.best_10k_achieved_at ?? achievedAt)
          : (stats?.best_10k_walk_achieved_at ?? achievedAt);

      if (best10kS !== null && best10kS > 0) {
        await this.upsertRankingRow(tx, {
          mode,
          scope: 'distance_10k',
          scopeKey: '10k',
          userId,
          elo,
          sortScore: -best10kS,
          metricValue: best10kS,
          tier,
          achievedAt: best10kAt,
          now,
        });
      } else {
        await tx.leaderboardRanking.deleteMany({
          where: { user_id: userId, mode, scope: 'distance_10k' },
        });
      }

      const areaScopes: Array<'city' | 'state' | 'country'> = ['city', 'state', 'country'];
      if (area) {
        for (const scope of areaScopes) {
          const scopeKey = buildScopeKey(scope, area);
          if (scopeKey) {
            await this.upsertRankingRow(tx, {
              mode,
              scope,
              scopeKey,
              userId,
              elo,
              sortScore: elo,
              metricValue: null,
              tier,
              achievedAt,
              now,
            });
          }
        }
      } else {
        await tx.leaderboardRanking.deleteMany({
          where: { user_id: userId, mode, scope: { in: areaScopes } },
        });
      }
    }
  }

  private async upsertRankingRow(
    tx: Prisma.TransactionClient,
    params: {
      mode: RatingType;
      scope: LeaderboardScope;
      scopeKey: string;
      userId: string;
      elo: number;
      sortScore: number;
      metricValue: number | null;
      tier: string;
      achievedAt: Date;
      now: Date;
    },
  ): Promise<void> {
    await tx.leaderboardRanking.upsert({
      where: {
        mode_scope_scope_key_user_id: {
          mode: params.mode,
          scope: params.scope,
          scope_key: params.scopeKey,
          user_id: params.userId,
        },
      },
      create: {
        mode: params.mode,
        scope: params.scope,
        scope_key: params.scopeKey,
        user_id: params.userId,
        elo: params.elo,
        sort_score: params.sortScore,
        metric_value: params.metricValue,
        tier: params.tier,
        achieved_at: params.achievedAt,
        updated_at: params.now,
      },
      update: {
        elo: params.elo,
        sort_score: params.sortScore,
        metric_value: params.metricValue,
        tier: params.tier,
        achieved_at: params.achievedAt,
        updated_at: params.now,
      },
    });
  }

  async syncUserRankings(userId: string, now = new Date()): Promise<void> {
    if (!this.prisma.leaderboardRanking) {
      return;
    }
    await this.txHelper.runInTransaction((tx) => this.syncUserRankingsInTx(tx, userId, now));
    this.rankCache.invalidatePrefix('areaRanks:');
  }

  async updateAreaRanks(
    userId: string,
    input: UpdateAreaRanksInput,
    now = new Date(),
  ): Promise<{ enabled: boolean; area: AreaLocation | null; areaRanks: AreaRanksSummaryDto }> {
    const updatedArea = await this.txHelper.runInTransaction(async (tx) => {
      const existing = await tx.userArea.findUnique({ where: { user_id: userId } });

      if (input.enabled) {
        const candidate =
          input.area ??
          (existing?.city && existing?.state && existing?.country
            ? {
                city: existing.city,
                state: existing.state,
                country: existing.country,
              }
            : null);

        if (!candidate) {
          throw AppException.validationFailed(
            'Enabling area ranks requires area { city, state, country } or a previously stored area.',
            [
              {
                field: 'area',
                rule: 'REQUIRED_WHEN_ENABLED',
                message: 'Provide city, state, and country when enabling area ranks.',
              },
            ],
          );
        }

        const city = normalizeAreaSegment(candidate.city);
        const state = normalizeAreaSegment(candidate.state);
        const country = normalizeCountryCode(candidate.country);

        const row = await tx.userArea.upsert({
          where: { user_id: userId },
          create: {
            user_id: userId,
            consent_enabled: true,
            city,
            state,
            country,
            area_updated_at: now,
            updated_at: now,
          },
          update: {
            consent_enabled: true,
            city,
            state,
            country,
            area_updated_at: now,
            updated_at: now,
          },
        });

        await this.syncUserRankingsInTx(tx, userId, now);
        return {
          enabled: true,
          area: {
            city: row.city!,
            state: row.state!,
            country: row.country!,
          },
        };
      }

      // Disabling deletes stored area immediately so the user disappears from area leaderboards.
      await tx.userArea.upsert({
        where: { user_id: userId },
        create: {
          user_id: userId,
          consent_enabled: false,
          city: null,
          state: null,
          country: null,
          area_updated_at: null,
          updated_at: now,
        },
        update: {
          consent_enabled: false,
          city: null,
          state: null,
          country: null,
          area_updated_at: null,
          updated_at: now,
        },
      });

      await this.syncUserRankingsInTx(tx, userId, now);
      return {
        enabled: false,
        area: null,
      };
    });

    this.rankCache.invalidatePrefix('areaRanks:');
    await this.identityLookup.syncAreaConsent(userId, input.enabled);

    const areaRanks = await this.getUserAreaRanks(userId, 'run', now);
    return {
      enabled: updatedArea.enabled,
      area: updatedArea.area,
      areaRanks,
    };
  }

  async getUserAreaRanks(
    userId: string,
    mode: RatingType = 'run',
    now = new Date(),
  ): Promise<AreaRanksSummaryDto> {
    if (!this.prisma.userArea?.findUnique) {
      return { enabled: false, items: [] };
    }

    const userArea = await this.prisma.userArea.findUnique({ where: { user_id: userId } });
    if (!userArea || !userArea.consent_enabled) {
      return { enabled: false, items: [] };
    }

    const scopes = await this.getConfiguredScopes();
    const scopeSignature = scopes.map((s) => `${s.scope}:${s.label}:${s.order}`).join('|');
    const area: AreaLocation | null =
      userArea.city && userArea.state && userArea.country
        ? { city: userArea.city, state: userArea.state, country: userArea.country }
        : null;
    const areaSignature = area ? `${area.country}:${area.state}:${area.city}` : 'none';
    const cacheKey = `areaRanks:${userId}:${mode}:${areaSignature}:${scopeSignature}`;

    const cached = this.rankCache.get<AreaRanksSummaryDto>(cacheKey, now.getTime());
    if (cached) {
      return cached;
    }

    const todayUtc = toUtcDateString(now);
    const items: AreaRankItemDto[] = [];

    for (const scopeDef of scopes) {
      if (
        scopeDef.scope !== 'global' &&
        scopeDef.scope !== 'distance_10k' &&
        scopeDef.scope !== 'city' &&
        scopeDef.scope !== 'state' &&
        scopeDef.scope !== 'country'
      ) {
        continue;
      }
      const scope = scopeDef.scope as LeaderboardScope;
      const scopeKey = buildScopeKey(scope, area);
      if (!scopeKey) {
        continue;
      }

      const rankInfo = await this.computeRankForUserInScope(
        userId,
        mode,
        scope,
        scopeKey,
        todayUtc,
      );
      items.push({
        scope: scopeDef.scope,
        label: scopeDef.label,
        rank: rankInfo.rank,
        total: rankInfo.total,
        delta: rankInfo.delta,
        caption: formatAreaRankCaption(rankInfo.rank, rankInfo.total, mode),
      });
    }

    const result: AreaRanksSummaryDto = { enabled: true, items };
    this.rankCache.set(cacheKey, result, this.appConfig.rankCacheTtlMs, now.getTime());
    return result;
  }

  private async computeRankForUserInScope(
    userId: string,
    mode: RatingType,
    scope: LeaderboardScope,
    scopeKey: string,
    todayUtc: string,
  ): Promise<{ rank: number | null; total: number; delta: number | null; elo: number | null }> {
    if (!this.prisma.leaderboardRanking) {
      return { rank: null, total: 0, delta: null, elo: null };
    }

    const [total, callerEntry] = await Promise.all([
      this.prisma.leaderboardRanking.count({
        where: { mode, scope, scope_key: scopeKey },
      }),
      this.prisma.leaderboardRanking.findUnique({
        where: {
          mode_scope_scope_key_user_id: {
            mode,
            scope,
            scope_key: scopeKey,
            user_id: userId,
          },
        },
      }),
    ]);

    if (!callerEntry) {
      return { rank: null, total, delta: null, elo: null };
    }

    const ahead = await this.prisma.leaderboardRanking.count({
      where: {
        mode,
        scope,
        scope_key: scopeKey,
        OR: [
          { sort_score: { gt: callerEntry.sort_score } },
          { sort_score: callerEntry.sort_score, achieved_at: { lt: callerEntry.achieved_at } },
          {
            sort_score: callerEntry.sort_score,
            achieved_at: callerEntry.achieved_at,
            user_id: { lt: callerEntry.user_id },
          },
        ],
      },
    });

    const rank = ahead + 1;
    let previousRank: number | null = null;
    if (this.prisma.areaRankSnapshot?.findFirst) {
      const prevSnap = await this.prisma.areaRankSnapshot.findFirst({
        where: {
          user_id: userId,
          mode,
          scope,
          scope_key: scopeKey,
          snapshot_date: { lt: todayUtc },
        },
        orderBy: { snapshot_date: 'desc' },
      });
      previousRank = prevSnap?.rank ?? null;
    }

    return {
      rank,
      total,
      delta: computeRankDelta(previousRank, rank),
      elo: callerEntry.elo,
    };
  }

  async getLeaderboard(callerUserId: string, query: LeaderboardQueryInput, now = new Date()) {
    const mode: RatingType = query.mode ?? query.type ?? 'run';
    const scope: LeaderboardScope = query.scope ?? 'global';
    const limit = Math.min(50, Math.max(1, query.limit ?? 20));
    const snapshot = this.configCache.getSnapshot();
    const label = await this.getScopeLabel(scope);
    const todayUtc = toUtcDateString(now);

    // Fallback when running under legacy unit test mock without LeaderboardRanking model
    if (!this.prisma.leaderboardRanking) {
      return this.legacyGlobalLeaderboard(callerUserId, mode, scope, label, limit);
    }

    let scopeKey: string | null = buildScopeKey(scope);
    if (scope === 'city' || scope === 'state' || scope === 'country') {
      const callerArea = this.prisma.userArea?.findUnique
        ? await this.prisma.userArea.findUnique({ where: { user_id: callerUserId } })
        : null;
      if (
        !callerArea?.consent_enabled ||
        !callerArea.city ||
        !callerArea.state ||
        !callerArea.country
      ) {
        const callerRating = await this.prisma.rating.findUnique({
          where: { user_id_type: { user_id: callerUserId, type: mode } },
          select: { rating: true, tier: true },
        });
        const fallbackElo = callerRating?.rating ?? snapshot.rating.start_rating;
        const fallbackTier =
          callerRating?.tier ??
          computeTier({ rating: fallbackElo, levelsClearedCount: 0, type: mode, config: snapshot });
        return {
          scope,
          scopeKey: null,
          label,
          me: { rank: null, total: 0, elo: fallbackElo, delta: null },
          items: [],
          nextCursor: null,
          type: mode,
          limit,
          entries: [],
          caller: { user_id: callerUserId, rating: fallbackElo, tier: fallbackTier, rank: null },
        };
      }
      scopeKey = buildScopeKey(scope, {
        city: callerArea.city,
        state: callerArea.state,
        country: callerArea.country,
      });
    }

    if (!scopeKey) {
      throw AppException.validationFailed(`Missing area for scope ${scope}.`, [
        {
          field: 'scope',
          rule: 'AREA_REQUIRED',
          message: `Area scope ${scope} is not configured.`,
        },
      ]);
    }

    const decodedCursor = query.cursor ? decodeLeaderboardCursor(query.cursor) : null;
    if (query.cursor && !decodedCursor) {
      throw AppException.validationFailed('Invalid leaderboard cursor.', [
        { field: 'cursor', rule: 'INVALID_CURSOR', message: 'Cursor could not be decoded.' },
      ]);
    }
    if (
      decodedCursor &&
      (decodedCursor.mode !== mode ||
        decodedCursor.scope !== scope ||
        decodedCursor.scopeKey !== scopeKey)
    ) {
      throw AppException.validationFailed('Leaderboard cursor does not match query.', [
        {
          field: 'cursor',
          rule: 'CURSOR_MISMATCH',
          message: 'Cursor scope or mode does not match request.',
        },
      ]);
    }

    const cursorDate = decodedCursor ? new Date(decodedCursor.achievedAt) : null;
    const whereClause: Prisma.LeaderboardRankingWhereInput = {
      mode,
      scope,
      scope_key: scopeKey,
      ...(decodedCursor && cursorDate
        ? {
            OR: [
              { sort_score: { lt: decodedCursor.sortScore } },
              {
                sort_score: decodedCursor.sortScore,
                achieved_at: { gt: cursorDate },
              },
              {
                sort_score: decodedCursor.sortScore,
                achieved_at: cursorDate,
                user_id: { gt: decodedCursor.userId },
              },
            ],
          }
        : {}),
    };

    const [rawRows, callerRankInfo, callerRating] = await Promise.all([
      this.prisma.leaderboardRanking.findMany({
        where: whereClause,
        orderBy: [{ sort_score: 'desc' }, { achieved_at: 'asc' }, { user_id: 'asc' }],
        take: limit + 1,
      }),
      this.computeRankForUserInScope(callerUserId, mode, scope, scopeKey, todayUtc),
      this.prisma.rating.findUnique({
        where: { user_id_type: { user_id: callerUserId, type: mode } },
        select: { rating: true, tier: true },
      }),
    ]);

    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const startOffset = decodedCursor?.offset ?? 0;

    const userIds = pageRows.map((r) => r.user_id);
    const [cachedAreas, identityProfiles] = await Promise.all([
      this.prisma.userArea?.findMany
        ? this.prisma.userArea.findMany({
            where: { user_id: { in: userIds } },
            select: { user_id: true, display_name: true, avatar_url: true },
          })
        : Promise.resolve([]),
      this.identityLookup.lookupUsers(userIds),
    ]);

    const areaMap = new Map(cachedAreas.map((a) => [a.user_id, a]));
    const items = pageRows.map((row, idx) => {
      const rank = startOffset + idx + 1;
      const idProf = identityProfiles.get(row.user_id);
      const cached = areaMap.get(row.user_id);
      const displayName = idProf?.displayName ?? cached?.display_name ?? 'Runner';
      const avatarUrl = idProf?.avatarUrl ?? cached?.avatar_url ?? null;
      return {
        rank,
        userId: row.user_id,
        displayName,
        avatarUrl,
        elo: row.elo,
        tier: row.tier,
        isMe: row.user_id === callerUserId,
        ...(row.metric_value !== null ? { best10kSeconds: row.metric_value } : {}),
      };
    });

    const lastRow = hasMore ? pageRows[pageRows.length - 1] : null;
    const nextCursor = lastRow
      ? encodeLeaderboardCursor({
          mode,
          scope,
          scopeKey,
          sortScore: lastRow.sort_score,
          achievedAt: lastRow.achieved_at.toISOString(),
          userId: lastRow.user_id,
          offset: startOffset + limit,
        })
      : null;

    const meElo = callerRankInfo.elo ?? callerRating?.rating ?? snapshot.rating.start_rating;
    const meTier =
      callerRating?.tier ??
      computeTier({ rating: meElo, levelsClearedCount: 0, type: mode, config: snapshot });

    return {
      scope,
      scopeKey,
      label,
      me: {
        rank: callerRankInfo.rank,
        total: callerRankInfo.total,
        elo: meElo,
        delta: callerRankInfo.delta,
      },
      items,
      nextCursor,
      type: mode,
      limit,
      entries: pageRows.map((row, idx) => ({
        rank: startOffset + idx + 1,
        user_id: row.user_id,
        rating: row.elo,
        tier: row.tier,
      })),
      caller: {
        user_id: callerUserId,
        rating: meElo,
        tier: meTier,
        rank: callerRankInfo.rank,
      },
    };
  }

  private async legacyGlobalLeaderboard(
    callerUserId: string,
    mode: RatingType,
    scope: LeaderboardScope,
    label: string,
    limit: number,
  ) {
    const snapshot = this.configCache.getSnapshot();
    const topRows = await this.prisma.rating.findMany({
      where: { type: mode },
      orderBy: [{ rating: 'desc' }, { user_id: 'asc' }],
      take: limit,
      select: { user_id: true, rating: true, tier: true },
    });

    const callerRow = await this.prisma.rating.findUnique({
      where: { user_id_type: { user_id: callerUserId, type: mode } },
      select: { user_id: true, rating: true, tier: true },
    });

    let callerRank: number | null = null;
    if (callerRow) {
      const aheadCount = await this.prisma.rating.count({
        where: {
          type: mode,
          OR: [
            { rating: { gt: callerRow.rating } },
            { rating: callerRow.rating, user_id: { lt: callerRow.user_id } },
          ],
        },
      });
      callerRank = aheadCount + 1;
    }

    const total = await this.prisma.rating.count({ where: { type: mode } });
    const meElo = callerRow?.rating ?? snapshot.rating.start_rating;
    const meTier =
      callerRow?.tier ??
      computeTier({ rating: meElo, levelsClearedCount: 0, type: mode, config: snapshot });

    return {
      scope,
      scopeKey: buildScopeKey(scope),
      label,
      me: {
        rank: callerRank,
        total,
        elo: meElo,
        delta: null,
      },
      items: topRows.map((row, idx) => ({
        rank: idx + 1,
        userId: row.user_id,
        displayName: 'Runner',
        avatarUrl: null,
        elo: row.rating,
        tier: row.tier,
        isMe: row.user_id === callerUserId,
      })),
      nextCursor: null,
      type: mode,
      limit,
      entries: topRows.map((row, idx) => ({
        rank: idx + 1,
        user_id: row.user_id,
        rating: row.rating,
        tier: row.tier,
      })),
      caller: {
        user_id: callerUserId,
        rating: meElo,
        tier: meTier,
        rank: callerRank,
      },
    };
  }

  /**
   * Computes and idempotently upserts daily rank snapshots across all scopes and modes.
   */
  async captureDailySnapshotsInTx(
    tx: Prisma.TransactionClient,
    snapshotDate: string,
    now = new Date(),
  ): Promise<number> {
    const affected = await tx.$executeRaw`
      INSERT INTO "area_rank_snapshots" (
        "user_id",
        "mode",
        "scope",
        "scope_key",
        "rank",
        "total",
        "snapshot_date",
        "created_at"
      )
      SELECT
        ranked."user_id",
        ranked."mode",
        ranked."scope",
        ranked."scope_key",
        ranked."rank"::integer,
        ranked."total"::integer,
        ${snapshotDate},
        ${now}
      FROM (
        SELECT
          lr."user_id",
          lr."mode",
          lr."scope",
          lr."scope_key",
          ROW_NUMBER() OVER (
            PARTITION BY lr."mode", lr."scope", lr."scope_key"
            ORDER BY lr."sort_score" DESC, lr."achieved_at" ASC, lr."user_id" ASC
          ) AS "rank",
          COUNT(*) OVER (
            PARTITION BY lr."mode", lr."scope", lr."scope_key"
          ) AS "total"
        FROM "leaderboard_rankings" lr
      ) ranked
      ON CONFLICT ("user_id", "mode", "scope", "scope_key", "snapshot_date")
      DO UPDATE SET
        "rank" = EXCLUDED."rank",
        "total" = EXCLUDED."total"
    `;
    return Number(affected);
  }
}
