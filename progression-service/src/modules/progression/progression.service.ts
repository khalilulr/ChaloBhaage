import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { AppException } from '../../common/errors/app.exception';
import { generateEventId, generateRatingEventId } from '../../common/ids/generate-id';
import {
  ActivityType,
  computeActivityRatingDelta,
  computeHighestClearedLevel,
  computeLevelProgress,
  computeLevelsClearedCount,
  computeRaceEloDeltas,
  computeTier,
  computeTierDetails,
  computeVerified10kSeconds,
  DEFAULT_MAX_RATING,
  DEFAULT_MIN_RATING,
  evaluateNewBadges,
  formatTimeMinutesSeconds,
  OwnerType,
  RatingType,
  recomputeStreak,
  toUtcDateString,
  validateFeaturedBadges,
  validateStreakFreeze,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from '../events/contract-validator.service';
import { WalletClient } from '../levels/wallet.client';
import { AreaRanksService, LeaderboardQueryInput } from './area-ranks.service';
import { IdentityLookupService } from './identity-lookup.service';
import { RankCacheService } from './rank-cache.service';

export interface ActivityProgressionInput {
  activity_id: string;
  owner_id: string;
  owner_type: OwnerType;
  type: ActivityType;
  started_at: string;
  distance_m: number;
  duration_s: number;
  avg_pace_s_per_km: number;
  best_km_s: number | null;
  splits?: number[];
  trace_id: string;
}

export interface RaceResultMemberInput {
  member_id: string;
  subject_id: string;
  subject_type: OwnerType;
  rank: number;
  distance_m: number;
  finish_s: number | null;
  tied: boolean;
}

export interface RaceFinishedInput {
  room_id: string;
  mode: 'timed' | 'distance';
  results: RaceResultMemberInput[];
  trace_id: string;
}

@Injectable()
export class ProgressionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly configCache: ConfigCacheService,
    private readonly contracts: ContractValidatorService,
    @Optional() private readonly areaRanksService?: AreaRanksService,
    @Optional() private readonly rankCache?: RankCacheService,
    @Optional() private readonly identityLookup?: IdentityLookupService,
    @Optional() private readonly walletClient?: WalletClient,
  ) {}

  async processActivityProgressionInTx(
    tx: Prisma.TransactionClient,
    input: ActivityProgressionInput,
    now = new Date(),
  ): Promise<void> {
    if (input.owner_type !== 'user') {
      return;
    }

    if (input.type !== 'run' && input.type !== 'walk') {
      // Treadmill does not update ratings, streaks, or run/walk stats.
      return;
    }

    const userId = input.owner_id;
    const activityType: RatingType = input.type;
    const snapshot = this.configCache.getSnapshot();

    // Replay-safe guard across distinct event_ids carrying the same activity_id
    const existingEvent = await tx.ratingEvent.findUnique({
      where: {
        user_id_type_source_ref_id: {
          user_id: userId,
          type: activityType,
          source: 'activity',
          ref_id: input.activity_id,
        },
      },
      select: { id: true },
    });
    if (existingEvent) {
      return;
    }

    // 1. Update user_stats
    await this.ensureAndLockUserStats(tx, userId);
    const currentStats = await tx.userStats.findUniqueOrThrow({ where: { user_id: userId } });
    const nextTotalKm = currentStats.total_km + input.distance_m / 1000;
    const nextRuns = currentStats.runs + (activityType === 'run' ? 1 : 0);
    const nextWalks = currentStats.walks + (activityType === 'walk' ? 1 : 0);
    const nextLongestRunM =
      activityType === 'run'
        ? Math.max(currentStats.longest_run_m, input.distance_m)
        : currentStats.longest_run_m;
    const nextBestKmS =
      activityType === 'run' && input.best_km_s !== null && input.best_km_s > 0
        ? currentStats.best_km_s === null
          ? input.best_km_s
          : Math.min(currentStats.best_km_s, input.best_km_s)
        : currentStats.best_km_s;
    const improvedBestKm =
      activityType === 'run' &&
      input.best_km_s !== null &&
      input.best_km_s > 0 &&
      (currentStats.best_km_s === null || input.best_km_s < currentStats.best_km_s);

    const verified10kS = computeVerified10kSeconds({
      distanceM: input.distance_m,
      durationS: input.duration_s,
      splits: input.splits,
    });
    const improvedRun10k =
      activityType === 'run' &&
      verified10kS !== null &&
      (currentStats.best_10k_s === null ||
        currentStats.best_10k_s === undefined ||
        verified10kS < currentStats.best_10k_s);
    const improvedWalk10k =
      activityType === 'walk' &&
      verified10kS !== null &&
      (currentStats.best_10k_walk_s === null ||
        currentStats.best_10k_walk_s === undefined ||
        verified10kS < currentStats.best_10k_walk_s);

    await tx.userStats.update({
      where: { user_id: userId },
      data: {
        total_km: nextTotalKm,
        runs: nextRuns,
        walks: nextWalks,
        longest_run_m: nextLongestRunM,
        best_km_s: nextBestKmS,
        ...(improvedBestKm ? { best_km_activity_id: input.activity_id } : {}),
        ...(improvedRun10k
          ? {
              best_10k_s: verified10kS,
              best_10k_achieved_at: now,
              best_10k_activity_id: input.activity_id,
            }
          : {}),
        ...(improvedWalk10k
          ? {
              best_10k_walk_s: verified10kS,
              best_10k_walk_achieved_at: now,
            }
          : {}),
        updated_at: now,
      },
    });

    // 2. Update rating and tier
    const levelsClearedCount = await tx.levelRecord.count({
      where: { user_id: userId, state: 'cleared' },
    });

    const lockedRating = await this.ensureAndLockRating(
      tx,
      userId,
      activityType,
      levelsClearedCount,
    );
    const ratingResult = computeActivityRatingDelta({
      rating: lockedRating.rating,
      type: activityType,
      distanceM: input.distance_m,
      durationS: input.duration_s,
      avgPaceSPerKm: input.avg_pace_s_per_km,
      config: snapshot.rating,
    });

    const newTier = computeTier({
      rating: ratingResult.newRating,
      levelsClearedCount,
      type: activityType,
      config: snapshot,
    });

    await tx.ratingEvent.create({
      data: {
        id: generateRatingEventId(),
        user_id: userId,
        type: activityType,
        source: 'activity',
        ref_id: input.activity_id,
        delta: ratingResult.delta,
        rating_before: lockedRating.rating,
        rating_after: ratingResult.newRating,
        config_version: snapshot.version,
        created_at: now,
      },
    });

    await tx.rating.update({
      where: { user_id_type: { user_id: userId, type: activityType } },
      data: {
        rating: ratingResult.newRating,
        tier: newTier,
        config_version: snapshot.version,
        ...(ratingResult.newRating !== lockedRating.rating ? { achieved_at: now } : {}),
        updated_at: now,
      },
    });

    if (newTier !== lockedRating.tier) {
      await this.enqueueRankChanged(tx, userId, activityType, newTier, input.trace_id, now);
    }

    // 3. Update streaks by UTC date of verified run or walk
    const activityDate = toUtcDateString(input.started_at);
    await tx.$executeRaw`
      INSERT INTO "user_activity_days" ("user_id", "day")
      VALUES (${userId}, ${activityDate})
      ON CONFLICT ("user_id", "day") DO NOTHING
    `;
    const streak = await this.recomputeAndSaveStreakInTx(tx, userId, now);

    // 4. Evaluate badges
    await this.evaluateAndAwardBadgesInTx(tx, userId, {
      traceId: input.trace_id,
      levelsClearedCount,
      streak,
      now,
    });

    // 5. Refresh leaderboard projections and invalidate rank cache
    await this.areaRanksService?.syncUserRankingsInTx(tx, userId, now);
    this.rankCache?.invalidatePrefix('areaRanks:');
  }

  async processRaceFinishedInTx(
    tx: Prisma.TransactionClient,
    input: RaceFinishedInput,
    now = new Date(),
  ): Promise<void> {
    const signedIn = input.results
      .filter((r) => r.subject_type === 'user')
      .sort((a, b) => a.subject_id.localeCompare(b.subject_id));

    if (signedIn.length === 0) {
      return;
    }

    const snapshot = this.configCache.getSnapshot();
    const minR = snapshot.rating.min_rating ?? DEFAULT_MIN_RATING;
    const maxR = snapshot.rating.max_rating ?? DEFAULT_MAX_RATING;

    // Filter out any already-processed participants for replay safety
    const eligible: RaceResultMemberInput[] = [];
    for (const r of signedIn) {
      const existing = await tx.ratingEvent.findUnique({
        where: {
          user_id_type_source_ref_id: {
            user_id: r.subject_id,
            type: 'run',
            source: 'race',
            ref_id: input.room_id,
          },
        },
        select: { id: true },
      });
      if (!existing) {
        eligible.push(r);
      }
    }

    if (eligible.length === 0) {
      return;
    }

    // Lock stats & ratings in deterministic user_id order
    const participants: Array<{
      member: RaceResultMemberInput;
      oldRating: number;
      oldTier: string;
      levelsClearedCount: number;
    }> = [];

    for (const member of eligible) {
      const userId = member.subject_id;
      await this.ensureAndLockUserStats(tx, userId);
      await tx.userStats.update({
        where: { user_id: userId },
        data: {
          races_finished: { increment: 1 },
          race_wins: { increment: member.rank === 1 ? 1 : 0 },
          updated_at: now,
        },
      });

      const levelsClearedCount = await tx.levelRecord.count({
        where: { user_id: userId, state: 'cleared' },
      });
      const ratingRow = await this.ensureAndLockRating(tx, userId, 'run', levelsClearedCount);
      participants.push({
        member,
        oldRating: ratingRow.rating,
        oldTier: ratingRow.tier,
        levelsClearedCount,
      });
    }

    const eloResults = computeRaceEloDeltas(
      participants.map((p) => ({
        userId: p.member.subject_id,
        rank: p.member.rank,
        tied: p.member.tied,
        rating: p.oldRating,
      })),
      snapshot.rating.race_k,
      minR,
      maxR,
    );

    const eloByUser = new Map(eloResults.map((e) => [e.userId, e]));

    for (const p of participants) {
      const userId = p.member.subject_id;
      const elo = eloByUser.get(userId)!;
      const newTier = computeTier({
        rating: elo.ratingAfter,
        levelsClearedCount: p.levelsClearedCount,
        type: 'run',
        config: snapshot,
      });

      await tx.ratingEvent.create({
        data: {
          id: generateRatingEventId(),
          user_id: userId,
          type: 'run',
          source: 'race',
          ref_id: input.room_id,
          delta: elo.delta,
          rating_before: elo.ratingBefore,
          rating_after: elo.ratingAfter,
          config_version: snapshot.version,
          created_at: now,
        },
      });

      await tx.rating.update({
        where: { user_id_type: { user_id: userId, type: 'run' } },
        data: {
          rating: elo.ratingAfter,
          tier: newTier,
          config_version: snapshot.version,
          ...(elo.ratingAfter !== p.oldRating ? { achieved_at: now } : {}),
          updated_at: now,
        },
      });

      if (newTier !== p.oldTier) {
        await this.enqueueRankChanged(tx, userId, 'run', newTier, input.trace_id, now);
      }

      await this.evaluateAndAwardBadgesInTx(tx, userId, {
        traceId: input.trace_id,
        levelsClearedCount: p.levelsClearedCount,
        now,
      });

      await this.areaRanksService?.syncUserRankingsInTx(tx, userId, now);
    }
    this.rankCache?.invalidatePrefix('areaRanks:');
  }

  async addStreakFreezeInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    now = new Date(),
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO "streaks" ("user_id", "current_days", "longest_days", "freezes_available", "updated_at")
      VALUES (${userId}, 0, 0, 1, ${now})
      ON CONFLICT ("user_id") DO UPDATE
      SET "freezes_available" = "streaks"."freezes_available" + 1,
          "updated_at" = ${now}
    `;
  }

  async applyStreakFreeze(
    userId: string,
    dateStr: string,
    now = new Date(),
    traceId = '',
  ): Promise<{
    date: string;
    freezes_available: number;
    current_days: number;
    longest_days: number;
  }> {
    const snapshot = this.configCache.getSnapshot();
    const windowDays = snapshot.streak_freeze_window_days ?? 7;
    const todayUtc = toUtcDateString(now);

    const result = await this.txHelper.runInTransaction(async (tx) => {
      await this.ensureAndLockStreak(tx, userId);
      const streakRow = await tx.streak.findUniqueOrThrow({ where: { user_id: userId } });

      const [activeRows, freezeRows] = await Promise.all([
        tx.userActivityDay.findMany({ where: { user_id: userId }, select: { day: true } }),
        tx.streakFreezeDay.findMany({ where: { user_id: userId }, select: { day: true } }),
      ]);

      const activeDays = new Set(activeRows.map((r) => r.day));
      const freezeDays = new Set(freezeRows.map((r) => r.day));

      const check = validateStreakFreeze({
        date: dateStr,
        todayUtc,
        windowDays,
        freezesAvailable: streakRow.freezes_available,
        activeDays,
        freezeDays,
      });
      if (!check.valid) {
        throw new AppException(check.errorCode, check.message);
      }

      await tx.streakFreezeDay.create({
        data: { user_id: userId, day: dateStr, created_at: now },
      });

      const updatedStreak = await tx.streak.update({
        where: { user_id: userId },
        data: {
          freezes_available: { decrement: 1 },
          updated_at: now,
        },
      });

      const recomputed = await this.recomputeAndSaveStreakInTx(tx, userId, now);
      await this.evaluateAndAwardBadgesInTx(tx, userId, {
        traceId,
        streak: recomputed,
        now,
      });

      return {
        date: dateStr,
        freezes_available: updatedStreak.freezes_available,
        current_days: recomputed.current_days,
        longest_days: recomputed.longest_days,
      };
    });

    // Notify wallet-service best-effort & idempotently to decrement consumable balance and audit usage
    if (this.walletClient) {
      await this.walletClient.useConsumable({
        owner_id: userId,
        item_id: 'streak_freeze',
        quantity: 1,
        ref_id: dateStr,
        idempotency_key: `streak_freeze:${userId}:${dateStr}`,
        reason: 'streak_freeze_applied',
        trace_id: traceId,
      });
    }

    return result;
  }

  async getProfile(userId: string) {
    const snapshot = this.configCache.getSnapshot();
    const badgeMap = new Map(snapshot.badges.map((b) => [b.id, b]));

    const [userLevel, levelsCleared, ratings, stats, streak, featuredBadges] = await Promise.all([
      this.prisma.userLevel.findUnique({ where: { user_id: userId } }),
      this.prisma.levelRecord.count({ where: { user_id: userId, state: 'cleared' } }),
      this.prisma.rating.findMany({ where: { user_id: userId } }),
      this.prisma.userStats.findUnique({ where: { user_id: userId } }),
      this.prisma.streak.findUnique({ where: { user_id: userId } }),
      this.prisma.userBadge.findMany({
        where: { user_id: userId, featured: true },
        orderBy: { earned_at: 'asc' },
        take: 3,
      }),
    ]);

    const runRow = ratings.find((r) => r.type === 'run');
    const walkRow = ratings.find((r) => r.type === 'walk');
    const startRating = snapshot.rating.start_rating;

    return {
      user_id: userId,
      current_level: userLevel?.current_level ?? 1,
      levels_cleared: levelsCleared,
      ratings: {
        run: {
          rating: runRow?.rating ?? startRating,
          tier:
            runRow?.tier ??
            computeTier({
              rating: startRating,
              levelsClearedCount: levelsCleared,
              type: 'run',
              config: snapshot,
            }),
        },
        walk: {
          rating: walkRow?.rating ?? startRating,
          tier:
            walkRow?.tier ??
            computeTier({
              rating: startRating,
              levelsClearedCount: levelsCleared,
              type: 'walk',
              config: snapshot,
            }),
        },
      },
      stats: {
        total_km: stats?.total_km ?? 0,
        runs: stats?.runs ?? 0,
        walks: stats?.walks ?? 0,
        longest_run_m: stats?.longest_run_m ?? 0,
        best_km_s: stats?.best_km_s ?? null,
        races_finished: stats?.races_finished ?? 0,
        race_wins: stats?.race_wins ?? 0,
      },
      streak: {
        current_days: streak?.current_days ?? 0,
        longest_days: streak?.longest_days ?? 0,
        last_active_date: streak?.last_active_date ?? null,
        freezes_available: streak?.freezes_available ?? 0,
      },
      featured_badges: featuredBadges.map((b) => {
        const def = badgeMap.get(b.badge_id);
        return {
          badge_id: b.badge_id,
          name: def?.name ?? b.badge_id,
          description: def?.description ?? null,
          earned_at: b.earned_at.toISOString(),
        };
      }),
    };
  }

  async getInternalProgress(userId: string) {
    const [profile, badgesCount, blockCache, premiumCache] = await Promise.all([
      this.getProfile(userId),
      this.prisma.userBadge.count({ where: { user_id: userId } }),
      this.prisma.levelsBlockCache.findUnique({ where: { user_id: userId } }),
      this.prisma.premiumCache.findUnique({ where: { user_id: userId } }),
    ]);

    const now = new Date();
    const blocked =
      blockCache !== null &&
      blockCache.blocked &&
      (blockCache.blocked_until === null || blockCache.blocked_until.getTime() > now.getTime());
    const premium =
      premiumCache !== null &&
      premiumCache.premium &&
      (premiumCache.premium_until === null || premiumCache.premium_until.getTime() > now.getTime());

    return {
      ...profile,
      badges_count: badgesCount,
      blocked,
      premium,
    };
  }

  async getBadges(userId: string) {
    const snapshot = this.configCache.getSnapshot();
    const earnedRows = await this.prisma.userBadge.findMany({
      where: { user_id: userId },
      orderBy: { earned_at: 'asc' },
    });

    const earnedById = new Map(earnedRows.map((r) => [r.badge_id, r]));
    const badgeConfigById = new Map(snapshot.badges.map((b) => [b.id, b]));

    const earned = earnedRows.map((r) => {
      const def = badgeConfigById.get(r.badge_id);
      return {
        badge_id: r.badge_id,
        name: def?.name ?? r.badge_id,
        description: def?.description ?? null,
        rule: def?.rule ?? null,
        earned_at: r.earned_at.toISOString(),
        featured: r.featured,
      };
    });

    const available = snapshot.badges
      .filter((b) => !earnedById.has(b.id))
      .map((b) => ({
        badge_id: b.id,
        name: b.name ?? b.id,
        description: b.description ?? null,
        rule: b.rule,
      }));

    return {
      earned,
      available,
      featured_max: 3,
    };
  }

  async setFeaturedBadges(userId: string, badgeIds: string[]) {
    const earnedRows = await this.prisma.userBadge.findMany({
      where: { user_id: userId },
      select: { badge_id: true },
    });
    const earnedSet = new Set(earnedRows.map((r) => r.badge_id));
    const check = validateFeaturedBadges(badgeIds, earnedSet, 3);
    if (!check.valid) {
      throw new AppException(check.errorCode, check.message);
    }

    await this.txHelper.runInTransaction(async (tx) => {
      await tx.userBadge.updateMany({
        where: { user_id: userId },
        data: { featured: false },
      });
      if (badgeIds.length > 0) {
        await tx.userBadge.updateMany({
          where: { user_id: userId, badge_id: { in: badgeIds } },
          data: { featured: true },
        });
      }
    });

    return { featured_badge_ids: badgeIds };
  }

  async getFullProfile(userId: string, mode: RatingType = 'run', now = new Date()) {
    const snapshot = this.configCache.getSnapshot();
    const badgeMap = new Map(snapshot.badges.map((b) => [b.id, b]));

    const [
      userLevel,
      levelRecords,
      ratings,
      stats,
      streak,
      allUserBadges,
      premiumCache,
      userArea,
      areaRanks,
      identityProfiles,
    ] = await Promise.all([
      this.prisma.userLevel.findUnique({ where: { user_id: userId } }),
      this.prisma.levelRecord?.findMany
        ? this.prisma.levelRecord.findMany({
            where: { user_id: userId },
            select: { level_number: true, state: true },
          })
        : Promise.resolve([]),
      this.prisma.rating.findMany({ where: { user_id: userId } }),
      this.prisma.userStats.findUnique({ where: { user_id: userId } }),
      this.prisma.streak.findUnique({ where: { user_id: userId } }),
      this.prisma.userBadge.findMany({
        where: { user_id: userId },
        orderBy: { earned_at: 'desc' },
      }),
      this.prisma.premiumCache?.findUnique
        ? this.prisma.premiumCache.findUnique({ where: { user_id: userId } })
        : Promise.resolve(null),
      this.prisma.userArea?.findUnique
        ? this.prisma.userArea.findUnique({ where: { user_id: userId } })
        : Promise.resolve(null),
      this.areaRanksService
        ? this.areaRanksService.getUserAreaRanks(userId, mode, now)
        : Promise.resolve({ enabled: false, items: [] }),
      this.identityLookup ? this.identityLookup.lookupUsers([userId]) : Promise.resolve(new Map()),
    ]);

    const levelsClearedCount =
      levelRecords.length > 0
        ? computeLevelsClearedCount(levelRecords)
        : await this.prisma.levelRecord.count({ where: { user_id: userId, state: 'cleared' } });
    const highestLevelCleared = computeHighestClearedLevel(levelRecords);
    const currentLevel = userLevel?.current_level ?? 1;

    const startRating = snapshot.rating.start_rating;
    const runRow = ratings.find((r) => r.type === 'run');
    const walkRow = ratings.find((r) => r.type === 'walk');

    const runDetails = computeTierDetails({
      rating: runRow?.rating ?? startRating,
      levelsClearedCount,
      type: 'run',
      config: snapshot,
    });
    const walkDetails = computeTierDetails({
      rating: walkRow?.rating ?? startRating,
      levelsClearedCount,
      type: 'walk',
      config: snapshot,
    });

    const isProFromCache =
      premiumCache !== null &&
      premiumCache.premium &&
      (premiumCache.premium_until === null || premiumCache.premium_until.getTime() > now.getTime());
    const identityUser = identityProfiles.get(userId);
    const displayName = identityUser?.displayName ?? userArea?.display_name ?? 'Runner';
    const avatarUrl = identityUser?.avatarUrl ?? userArea?.avatar_url ?? null;
    const isPro = identityUser?.premium ?? isProFromCache;

    const earnedSet = new Set(allUserBadges.map((b) => b.badge_id));
    const featured = allUserBadges
      .filter((b) => b.featured)
      .slice(0, 3)
      .map((b) => {
        const def = badgeMap.get(b.badge_id);
        return {
          id: b.badge_id,
          name: def?.name ?? b.badge_id,
          description: def?.description ?? null,
          earnedAt: b.earned_at.toISOString(),
        };
      });
    const recent = allUserBadges.slice(0, 5).map((b) => {
      const def = badgeMap.get(b.badge_id);
      return {
        id: b.badge_id,
        name: def?.name ?? b.badge_id,
        description: def?.description ?? null,
        earnedAt: b.earned_at.toISOString(),
        featured: b.featured,
      };
    });
    const locked = snapshot.badges
      .filter((b) => !earnedSet.has(b.id))
      .map((b) => ({
        id: b.id,
        name: b.name ?? b.id,
        description: b.description ?? null,
        rule: b.rule,
      }));

    const personalBests: Array<{
      id: string;
      label: string;
      value: string;
      unit: string;
      runId: string | null;
    }> = [];
    if (stats?.best_10k_s !== null && stats?.best_10k_s !== undefined && stats.best_10k_s > 0) {
      personalBests.push({
        id: 'best_10k',
        label: 'Best 10K',
        value: formatTimeMinutesSeconds(stats.best_10k_s),
        unit: 'time',
        runId: stats.best_10k_activity_id ?? null,
      });
    }
    if (stats?.best_km_s !== null && stats?.best_km_s !== undefined && stats.best_km_s > 0) {
      personalBests.push({
        id: 'best_1k',
        label: 'Fastest 1K',
        value: formatTimeMinutesSeconds(stats.best_km_s),
        unit: 'time',
        runId: stats.best_km_activity_id ?? null,
      });
    }
    if ((stats?.longest_run_m ?? 0) > 0) {
      personalBests.push({
        id: 'longest_run',
        label: 'Longest Run',
        value: ((stats?.longest_run_m ?? 0) / 1000).toFixed(2),
        unit: 'km',
        runId: null,
      });
    }

    const levelProgress = computeLevelProgress({
      currentLevel,
      records: levelRecords,
      config: snapshot,
      longestRunM: stats?.longest_run_m ?? 0,
    });

    return {
      user: {
        id: userId,
        displayName,
        avatarUrl,
        isPro,
      },
      ratings: {
        run: runDetails,
        walk: walkDetails,
      },
      areaRanks,
      records: {
        highestLevelCleared,
        currentLevel,
        levelsClearedCount,
        longestStreakDays: streak?.longest_days ?? 0,
        currentStreakDays: streak?.current_days ?? 0,
        raceWins: stats?.race_wins ?? 0,
        totalDistanceKm: Math.round((stats?.total_km ?? 0) * 100) / 100,
      },
      personalBests,
      badges: {
        earnedCount: allUserBadges.length,
        totalCount: snapshot.badges.length,
        featuredLimit: 3,
        featured,
        recent,
        locked,
      },
      levelProgress,
    };
  }

  async getLeaderboard(
    callerUserId: string,
    typeOrQuery: RatingType | LeaderboardQueryInput = 'run',
    limit = 20,
  ) {
    const query: LeaderboardQueryInput =
      typeof typeOrQuery === 'string'
        ? { type: typeOrQuery, mode: typeOrQuery, limit }
        : typeOrQuery;
    if (this.areaRanksService) {
      return this.areaRanksService.getLeaderboard(callerUserId, query);
    }

    const type: RatingType = query.mode ?? query.type ?? 'run';
    const effectiveLimit = Math.min(50, Math.max(1, query.limit ?? limit ?? 20));
    const snapshot = this.configCache.getSnapshot();
    const topRows = await this.prisma.rating.findMany({
      where: { type },
      orderBy: [{ rating: 'desc' }, { user_id: 'asc' }],
      take: effectiveLimit,
      select: { user_id: true, rating: true, tier: true },
    });

    const callerRow = await this.prisma.rating.findUnique({
      where: { user_id_type: { user_id: callerUserId, type } },
      select: { user_id: true, rating: true, tier: true },
    });

    let callerRank: number | null = null;
    if (callerRow) {
      const aheadCount = await this.prisma.rating.count({
        where: {
          type,
          OR: [
            { rating: { gt: callerRow.rating } },
            { rating: callerRow.rating, user_id: { lt: callerRow.user_id } },
          ],
        },
      });
      callerRank = aheadCount + 1;
    }

    return {
      type,
      limit: effectiveLimit,
      entries: topRows.map((row, idx) => ({
        rank: idx + 1,
        user_id: row.user_id,
        rating: row.rating,
        tier: row.tier,
      })),
      caller: callerRow
        ? {
            user_id: callerRow.user_id,
            rating: callerRow.rating,
            tier: callerRow.tier,
            rank: callerRank,
          }
        : {
            user_id: callerUserId,
            rating: snapshot.rating.start_rating,
            tier: computeTier({
              rating: snapshot.rating.start_rating,
              levelsClearedCount: 0,
              type,
              config: snapshot,
            }),
            rank: null,
          },
    };
  }

  private async ensureAndLockUserStats(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO "user_stats" ("user_id")
      VALUES (${userId})
      ON CONFLICT ("user_id") DO NOTHING
    `;
    await tx.$queryRaw`
      SELECT "user_id" FROM "user_stats" WHERE "user_id" = ${userId} FOR UPDATE
    `;
  }

  private async ensureAndLockRating(
    tx: Prisma.TransactionClient,
    userId: string,
    type: RatingType,
    levelsClearedCount: number,
  ): Promise<{ rating: number; tier: string }> {
    const snapshot = this.configCache.getSnapshot();
    const startRating = snapshot.rating.start_rating;
    const initialTier = computeTier({
      rating: startRating,
      levelsClearedCount,
      type,
      config: snapshot,
    });

    await tx.$executeRaw`
      INSERT INTO "ratings" ("user_id", "type", "rating", "tier", "config_version")
      VALUES (${userId}, ${type}, ${startRating}, ${initialTier}, ${snapshot.version})
      ON CONFLICT ("user_id", "type") DO NOTHING
    `;

    const rows = await tx.$queryRaw<Array<{ rating: number; tier: string }>>`
      SELECT "rating", "tier"
      FROM "ratings"
      WHERE "user_id" = ${userId} AND "type" = ${type}
      FOR UPDATE
    `;
    return rows[0] ?? { rating: startRating, tier: initialTier };
  }

  private async ensureAndLockStreak(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO "streaks" ("user_id", "current_days", "longest_days", "freezes_available")
      VALUES (${userId}, 0, 0, 0)
      ON CONFLICT ("user_id") DO NOTHING
    `;
    await tx.$queryRaw`
      SELECT "user_id" FROM "streaks" WHERE "user_id" = ${userId} FOR UPDATE
    `;
  }

  private async recomputeAndSaveStreakInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ): Promise<{ current_days: number; longest_days: number }> {
    await this.ensureAndLockStreak(tx, userId);
    const existingStreak = await tx.streak.findUniqueOrThrow({ where: { user_id: userId } });

    const [activeRows, freezeRows] = await Promise.all([
      tx.userActivityDay.findMany({ where: { user_id: userId }, select: { day: true } }),
      tx.streakFreezeDay.findMany({ where: { user_id: userId }, select: { day: true } }),
    ]);

    const computed = recomputeStreak({
      activeDays: activeRows.map((r) => r.day),
      freezeDays: new Set(freezeRows.map((r) => r.day)),
      previousLongestDays: existingStreak.longest_days,
    });

    await tx.streak.update({
      where: { user_id: userId },
      data: {
        current_days: computed.currentDays,
        longest_days: computed.longestDays,
        last_active_date: computed.lastActiveDate,
        updated_at: now,
      },
    });

    return {
      current_days: computed.currentDays,
      longest_days: computed.longestDays,
    };
  }

  private async evaluateAndAwardBadgesInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    opts: {
      traceId: string;
      levelsClearedCount?: number;
      streak?: { current_days: number; longest_days: number };
      now: Date;
    },
  ): Promise<void> {
    const snapshot = this.configCache.getSnapshot();
    const [stats, streakRow, userLevel, levelsCleared, existingBadges] = await Promise.all([
      tx.userStats.findUnique({ where: { user_id: userId } }),
      opts.streak
        ? Promise.resolve(opts.streak)
        : tx.streak.findUnique({ where: { user_id: userId } }),
      tx.userLevel.findUnique({ where: { user_id: userId } }),
      opts.levelsClearedCount !== undefined
        ? Promise.resolve(opts.levelsClearedCount)
        : tx.levelRecord.count({ where: { user_id: userId, state: 'cleared' } }),
      tx.userBadge.findMany({ where: { user_id: userId }, select: { badge_id: true } }),
    ]);

    const newlyEarned = evaluateNewBadges(
      snapshot.badges,
      {
        stats: {
          total_km: stats?.total_km ?? 0,
          runs: stats?.runs ?? 0,
          walks: stats?.walks ?? 0,
          longest_run_m: stats?.longest_run_m ?? 0,
          best_km_s: stats?.best_km_s ?? null,
          races_finished: stats?.races_finished ?? 0,
          race_wins: stats?.race_wins ?? 0,
        },
        streak: {
          current_days: streakRow?.current_days ?? 0,
          longest_days: streakRow?.longest_days ?? 0,
        },
        levelsClearedCount: levelsCleared,
        currentLevel: userLevel?.current_level ?? 1,
      },
      new Set(existingBadges.map((b) => b.badge_id)),
    );

    for (const badge of newlyEarned) {
      const inserted = await tx.$executeRaw`
        INSERT INTO "user_badges" ("user_id", "badge_id", "earned_at", "featured", "config_version")
        VALUES (${userId}, ${badge.id}, ${opts.now}, false, ${snapshot.version})
        ON CONFLICT ("user_id", "badge_id") DO NOTHING
      `;
      if (Number(inserted) === 1) {
        await this.enqueueBadgeAwarded(tx, userId, badge.id, opts.traceId, opts.now);
      }
    }
  }

  private async enqueueRankChanged(
    tx: Prisma.TransactionClient,
    userId: string,
    type: RatingType,
    tier: string,
    traceId: string,
    now: Date,
  ): Promise<void> {
    const eventId = generateEventId();
    const envelope = {
      event_id: eventId,
      type: 'rank.changed',
      version: 1,
      occurred_at: now.toISOString(),
      producer: 'progression-service',
      trace_id: traceId,
      payload: { user_id: userId, type, tier },
    };
    const validation = this.contracts.validate('rank.changed', envelope);
    if (!validation.valid) {
      throw new Error(`Invalid outgoing rank.changed event: ${validation.reason}`);
    }
    await tx.outbox.create({
      data: {
        id: eventId,
        topic: 'rank.changed',
        payload: envelope as Prisma.InputJsonValue,
      },
    });
  }

  private async enqueueBadgeAwarded(
    tx: Prisma.TransactionClient,
    userId: string,
    badgeId: string,
    traceId: string,
    now: Date,
  ): Promise<void> {
    const eventId = generateEventId();
    const envelope = {
      event_id: eventId,
      type: 'badge.awarded',
      version: 1,
      occurred_at: now.toISOString(),
      producer: 'progression-service',
      trace_id: traceId,
      payload: { user_id: userId, badge_id: badgeId },
    };
    const validation = this.contracts.validate('badge.awarded', envelope);
    if (!validation.valid) {
      throw new Error(`Invalid outgoing badge.awarded event: ${validation.reason}`);
    }
    await tx.outbox.create({
      data: {
        id: eventId,
        topic: 'badge.awarded',
        payload: envelope as Prisma.InputJsonValue,
      },
    });
  }
}
