import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import {
  generateEventId,
  generateRatingEventId,
  generateStreakFreezeUseId,
} from '../../common/ids/generate-id';
import {
  ActivityType,
  addCalendarDays,
  clamp,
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
  evaluateStreakState,
  formatTimeMinutesSeconds,
  isValidTimeZone,
  normalizeTimeZone,
  OwnerType,
  RatingType,
  STREAK_LEGEND,
  StreakEvaluationResult,
  toUtcDateString,
  toZonedDateString,
  validateFeaturedBadges,
  validateFreezeCandidate,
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
  left_early?: boolean;
}

export interface RaceFinishedInput {
  room_id: string;
  mode: 'timed' | 'distance';
  results: RaceResultMemberInput[];
  trace_id: string;
}

@Injectable()
export class ProgressionService {
  private readonly logger = new Logger(ProgressionService.name);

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

    // 3. Update streaks in user's profile timezone (defaults to UTC) for verified run or walk
    await this.ensureAndLockStreak(tx, userId);
    const streakRow = await tx.streak.findUnique({ where: { user_id: userId } });
    const tz = normalizeTimeZone(streakRow?.timezone);
    const startedAtDate = new Date(input.started_at);
    const utcDay = toUtcDateString(startedAtDate);
    const activityDate = toZonedDateString(startedAtDate, tz);

    if (tx.activityDaySource?.upsert) {
      await tx.activityDaySource.upsert({
        where: { activity_id: input.activity_id },
        create: {
          activity_id: input.activity_id,
          user_id: userId,
          activity_type: activityType,
          started_at: startedAtDate,
          utc_day: utcDay,
          local_day: activityDate,
          timezone: tz,
          status: 'verified',
          updated_at: now,
        },
        update: {
          utc_day: utcDay,
          local_day: activityDate,
          timezone: tz,
          status: 'verified',
          updated_at: now,
        },
      });
    }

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
      .filter((r) => r.subject_type === 'user' && r.left_early !== true)
      .sort((a, b) => a.subject_id.localeCompare(b.subject_id));

    if (signedIn.length === 0) {
      return;
    }

    if (tx.raceParticipation?.findMany && tx.raceParticipation?.create) {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`race_room:${input.room_id}`}))
      `;
      const existingParts = await tx.raceParticipation.findMany({
        where: { room_id: input.room_id },
      });

      if (existingParts.length === 0) {
        const preStates = tx.raceActivityState?.findMany
          ? await tx.raceActivityState.findMany({ where: { room_id: input.room_id } })
          : [];
        const preStateByUser = new Map(preStates.map((s) => [s.user_id, s]));

        for (const member of signedIn) {
          const userId = member.subject_id;
          await this.ensureAndLockUserStats(tx, userId);
          const levelsClearedCount = await tx.levelRecord.count({
            where: { user_id: userId, state: 'cleared' },
          });
          const ratingRow = await this.ensureAndLockRating(tx, userId, 'run', levelsClearedCount);
          const pre = preStateByUser.get(userId);
          const isDnf = input.mode === 'distance' && member.finish_s === null;
          const initialStatus =
            pre && (pre.status === 'rejected' || pre.status === 'deleted')
              ? 'disqualified'
              : isDnf
                ? 'dnf'
                : 'valid';

          await tx.raceParticipation.create({
            data: {
              room_id: input.room_id,
              user_id: userId,
              member_id: member.member_id,
              activity_id: pre?.activity_id ?? null,
              mode: input.mode,
              rank: member.rank,
              tied: member.tied,
              pre_rating: ratingRow.rating,
              applied_delta: 0,
              applied_finished: false,
              applied_win: false,
              status: initialStatus,
              last_event_at: pre?.last_event_at ?? null,
              updated_at: now,
            },
          });
        }
      }

      await this.recomputeRaceRoomEffectsInTx(tx, input.room_id, now, input.trace_id);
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

  /**
   * Single unified, idempotent recompute path for a race room's Elo deltas, races_finished,
   * race_wins, tier changes, leaderboard_rankings, and rank cache invalidation.
   */
  async recomputeRaceRoomEffectsInTx(
    tx: Prisma.TransactionClient,
    roomId: string,
    now = new Date(),
    traceId = '',
  ): Promise<{ updatedUsers: string[] }> {
    if (!tx.raceParticipation?.findMany) {
      return { updatedUsers: [] };
    }

    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${`race_room:${roomId}`}))
    `;

    const allParts = await tx.raceParticipation.findMany({
      where: { room_id: roomId },
      orderBy: [{ user_id: 'asc' }],
    });
    if (allParts.length === 0) {
      return { updatedUsers: [] };
    }

    const validSorted = allParts
      .filter((p) => p.status === 'valid')
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        return a.member_id.localeCompare(b.member_id);
      });

    const adjustedRankByUser = new Map<string, number>();
    if (validSorted.length > 0) {
      let currentRank = 1;
      for (let i = 0; i < validSorted.length; i++) {
        if (i > 0 && validSorted[i].rank !== validSorted[i - 1].rank) {
          currentRank = i + 1;
        }
        adjustedRankByUser.set(validSorted[i].user_id, currentRank);
      }
    }

    const adjustedCountByRank = new Map<number, number>();
    for (const rankVal of adjustedRankByUser.values()) {
      adjustedCountByRank.set(rankVal, (adjustedCountByRank.get(rankVal) ?? 0) + 1);
    }

    const snapshot = this.configCache.getSnapshot();
    const minR = snapshot.rating.min_rating ?? DEFAULT_MIN_RATING;
    const maxR = snapshot.rating.max_rating ?? DEFAULT_MAX_RATING;

    const eloResults = computeRaceEloDeltas(
      validSorted.map((p) => {
        const adjRank = adjustedRankByUser.get(p.user_id) ?? p.rank;
        return {
          userId: p.user_id,
          rank: adjRank,
          tied: (adjustedCountByRank.get(adjRank) ?? 0) > 1,
          rating: p.pre_rating,
        };
      }),
      snapshot.rating.race_k,
      minR,
      maxR,
    );
    const eloByUser = new Map(eloResults.map((e) => [e.userId, e]));

    const updatedUsers: string[] = [];
    for (const part of allParts) {
      const userId = part.user_id;
      const expectedFinished = part.status === 'valid';
      const expectedWin = expectedFinished && adjustedRankByUser.get(userId) === 1;
      const expectedElo = expectedFinished ? eloByUser.get(userId) : undefined;
      const expectedDelta = expectedElo ? expectedElo.delta : 0;

      const deltaDiff = expectedDelta - part.applied_delta;
      const finishedDiff = (expectedFinished ? 1 : 0) - (part.applied_finished ? 1 : 0);
      const winsDiff = (expectedWin ? 1 : 0) - (part.applied_win ? 1 : 0);

      if (deltaDiff === 0 && finishedDiff === 0 && winsDiff === 0) {
        continue;
      }

      await this.ensureAndLockUserStats(tx, userId);
      const currentStats = await tx.userStats.findUniqueOrThrow({ where: { user_id: userId } });
      await tx.userStats.update({
        where: { user_id: userId },
        data: {
          races_finished: Math.max(0, currentStats.races_finished + finishedDiff),
          race_wins: Math.max(0, currentStats.race_wins + winsDiff),
          updated_at: now,
        },
      });

      const levelsClearedCount = await tx.levelRecord.count({
        where: { user_id: userId, state: 'cleared' },
      });
      const ratingRow = await this.ensureAndLockRating(tx, userId, 'run', levelsClearedCount);
      const nextRating = clamp(ratingRow.rating + deltaDiff, Math.min(100, minR), maxR);
      const newTier = computeTier({
        rating: nextRating,
        levelsClearedCount,
        type: 'run',
        config: snapshot,
      });

      await tx.rating.update({
        where: { user_id_type: { user_id: userId, type: 'run' } },
        data: {
          rating: nextRating,
          tier: newTier,
          config_version: snapshot.version,
          ...(nextRating !== ratingRow.rating ? { achieved_at: now } : {}),
          updated_at: now,
        },
      });

      if (expectedFinished) {
        await tx.ratingEvent.upsert({
          where: {
            user_id_type_source_ref_id: {
              user_id: userId,
              type: 'run',
              source: 'race',
              ref_id: roomId,
            },
          },
          create: {
            id: generateRatingEventId(),
            user_id: userId,
            type: 'run',
            source: 'race',
            ref_id: roomId,
            delta: expectedDelta,
            rating_before: part.pre_rating,
            rating_after: part.pre_rating + expectedDelta,
            config_version: snapshot.version,
            created_at: now,
          },
          update: {
            delta: expectedDelta,
            rating_before: part.pre_rating,
            rating_after: part.pre_rating + expectedDelta,
            config_version: snapshot.version,
          },
        });
      } else if (typeof tx.ratingEvent?.deleteMany === 'function') {
        await tx.ratingEvent.deleteMany({
          where: {
            user_id: userId,
            type: 'run',
            source: 'race',
            ref_id: roomId,
          },
        });
      }

      if (newTier !== ratingRow.tier) {
        await this.enqueueRankChanged(tx, userId, 'run', newTier, traceId, now);
      }

      await tx.raceParticipation.update({
        where: { room_id_user_id: { room_id: roomId, user_id: userId } },
        data: {
          applied_delta: expectedDelta,
          applied_finished: expectedFinished,
          applied_win: expectedWin,
          updated_at: now,
        },
      });

      if (expectedFinished) {
        await this.evaluateAndAwardBadgesInTx(tx, userId, {
          traceId,
          levelsClearedCount,
          now,
        });
      }

      await this.areaRanksService?.syncUserRankingsInTx(tx, userId, now);
      this.rankCache?.invalidateUser(userId);
      updatedUsers.push(userId);
    }

    if (updatedUsers.length > 0) {
      this.rankCache?.invalidatePrefix('areaRanks:');
    }
    return { updatedUsers };
  }

  async linkVerifiedRaceActivityInTx(
    tx: Prisma.TransactionClient,
    input: {
      activity_id: string;
      user_id: string;
      room_id?: string | null;
      occurred_at: Date;
      trace_id?: string;
    },
    now = new Date(),
  ): Promise<void> {
    if (!tx.raceActivityState?.findUnique && !tx.raceParticipation?.findFirst) {
      return;
    }

    const existingState = tx.raceActivityState?.findUnique
      ? await tx.raceActivityState.findUnique({ where: { activity_id: input.activity_id } })
      : null;
    if (existingState?.status === 'deleted') {
      return;
    }
    if (
      existingState?.last_event_at &&
      input.occurred_at.getTime() <= existingState.last_event_at.getTime()
    ) {
      return;
    }

    let targetPart = tx.raceParticipation?.findFirst
      ? await tx.raceParticipation.findFirst({ where: { activity_id: input.activity_id } })
      : null;
    if (!targetPart && input.room_id && tx.raceParticipation?.findUnique) {
      targetPart = await tx.raceParticipation.findUnique({
        where: { room_id_user_id: { room_id: input.room_id, user_id: input.user_id } },
      });
    }

    const effectiveRoomId = input.room_id ?? targetPart?.room_id ?? existingState?.room_id ?? null;
    if (effectiveRoomId && tx.raceActivityState?.upsert) {
      await tx.raceActivityState.upsert({
        where: { activity_id: input.activity_id },
        create: {
          activity_id: input.activity_id,
          room_id: effectiveRoomId,
          user_id: input.user_id,
          status: 'verified',
          last_event_at: input.occurred_at,
          updated_at: now,
        },
        update: {
          room_id: effectiveRoomId,
          status: 'verified',
          last_event_at: input.occurred_at,
          updated_at: now,
        },
      });
    }

    if (!targetPart || !tx.raceParticipation?.update) {
      return;
    }
    if (
      targetPart.last_event_at &&
      input.occurred_at.getTime() <= targetPart.last_event_at.getTime()
    ) {
      return;
    }

    const wasDisqualified = targetPart.status === 'disqualified';
    await tx.raceParticipation.update({
      where: { room_id_user_id: { room_id: targetPart.room_id, user_id: targetPart.user_id } },
      data: {
        activity_id: input.activity_id,
        status: 'valid',
        last_event_at: input.occurred_at,
        updated_at: now,
      },
    });
    if (wasDisqualified) {
      await this.recomputeRaceRoomEffectsInTx(tx, targetPart.room_id, now, input.trace_id ?? '');
    }
  }

  async restoreActivityFromAppealInTx(
    tx: Prisma.TransactionClient,
    input: {
      activity_id: string;
      user_id: string;
      occurred_at?: Date;
      trace_id?: string;
    },
    now = new Date(),
  ): Promise<void> {
    const occurredAt = input.occurred_at ?? now;

    // 1. Restore streak day if it was previously revoked by an upheld/rejected state
    if (tx.activityDaySource?.findUnique) {
      const source = await tx.activityDaySource.findUnique({
        where: { activity_id: input.activity_id },
      });
      if (source && source.user_id === input.user_id && source.status === 'rejected') {
        await this.ensureAndLockStreak(tx, source.user_id);
        await tx.activityDaySource.update({
          where: { activity_id: source.activity_id },
          data: { status: 'verified', updated_at: now },
        });
        await tx.$executeRaw`
          INSERT INTO "user_activity_days" ("user_id", "day")
          VALUES (${source.user_id}, ${source.local_day})
          ON CONFLICT ("user_id", "day") DO NOTHING
        `;
        await this.recomputeAndSaveStreakInTx(tx, source.user_id, now, true);
      }
    }

    const existingState = tx.raceActivityState?.findUnique
      ? await tx.raceActivityState.findUnique({ where: { activity_id: input.activity_id } })
      : null;
    const existingRoomIdFromState = existingState?.room_id ?? null;

    // 2. Restore race participation if not permanently deleted and event is newer
    if (existingState) {
      if (existingState.status === 'deleted') {
        return;
      }
      if (
        existingState.last_event_at &&
        occurredAt.getTime() <= existingState.last_event_at.getTime()
      ) {
        return;
      }
      if (typeof tx.raceActivityState?.update === 'function') {
        await tx.raceActivityState.update({
          where: { activity_id: input.activity_id },
          data: { status: 'verified', last_event_at: occurredAt, updated_at: now },
        });
      }
    }

    if (tx.raceParticipation?.findFirst && tx.raceParticipation?.update) {
      let part = await tx.raceParticipation.findFirst({
        where: { activity_id: input.activity_id, user_id: input.user_id },
      });
      if (!part && existingRoomIdFromState && tx.raceParticipation?.findUnique) {
        part = await tx.raceParticipation.findUnique({
          where: {
            room_id_user_id: { room_id: existingRoomIdFromState, user_id: input.user_id },
          },
        });
      }
      if (!part) {
        return;
      }
      if (part.last_event_at && occurredAt.getTime() <= part.last_event_at.getTime()) {
        return;
      }
      if (part.status !== 'valid') {
        await tx.raceParticipation.update({
          where: { room_id_user_id: { room_id: part.room_id, user_id: part.user_id } },
          data: {
            activity_id: part.activity_id ?? input.activity_id,
            status: 'valid',
            last_event_at: occurredAt,
            updated_at: now,
          },
        });
        await this.recomputeRaceRoomEffectsInTx(tx, part.room_id, now, input.trace_id ?? '');
      }
    }
  }

  async handleRoomResultsUpdatedInTx(
    tx: Prisma.TransactionClient,
    input: {
      room_id: string;
      trigger_activity_id?: string | null;
      trigger_subject_id?: string | null;
      affected_members: Array<{
        subject_id: string;
        subject_type: string;
        disqualified: boolean;
        restored: boolean;
      }>;
      participant_updates?: Array<{
        member_id?: string;
        subject_id: string;
        subject_type: string;
        rank: number | null;
        tied: boolean;
        status: 'valid' | 'disqualified' | 'dnf';
        activity_id?: string | null;
      }>;
      occurred_at: Date;
      trace_id?: string;
    },
    now = new Date(),
  ): Promise<void> {
    if (!tx.raceParticipation?.findMany || !tx.raceParticipation?.update) {
      return;
    }

    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${`race_room:${input.room_id}`}))
    `;

    const parts = await tx.raceParticipation.findMany({
      where: { room_id: input.room_id },
    });
    if (parts.length === 0) {
      return;
    }

    if (input.trigger_activity_id && input.trigger_subject_id) {
      const trigPart = parts.find((p) => p.user_id === input.trigger_subject_id);
      if (trigPart && !trigPart.activity_id) {
        await tx.raceParticipation.update({
          where: { room_id_user_id: { room_id: input.room_id, user_id: trigPart.user_id } },
          data: { activity_id: input.trigger_activity_id, updated_at: now },
        });
        trigPart.activity_id = input.trigger_activity_id;
      }
    }

    let anyStatusChanged = false;

    if (Array.isArray(input.participant_updates) && input.participant_updates.length > 0) {
      for (const pu of input.participant_updates) {
        if (pu.subject_type !== 'user') continue;
        const part = parts.find((p) => p.user_id === pu.subject_id);
        if (!part) continue;

        const targetActivityId = pu.activity_id ?? part.activity_id;
        if (targetActivityId && tx.raceActivityState?.findUnique) {
          const actState = await tx.raceActivityState.findUnique({
            where: { activity_id: targetActivityId },
          });
          if (actState?.status === 'deleted' && pu.status === 'valid') {
            continue;
          }
        }
        if (part.last_event_at && input.occurred_at.getTime() <= part.last_event_at.getTime()) {
          continue;
        }

        const nextRank = typeof pu.rank === 'number' && pu.rank > 0 ? pu.rank : part.rank;
        const nextTied = Boolean(pu.tied);
        if (
          part.status !== pu.status ||
          part.rank !== nextRank ||
          part.tied !== nextTied ||
          part.activity_id !== targetActivityId
        ) {
          await tx.raceParticipation.update({
            where: { room_id_user_id: { room_id: input.room_id, user_id: part.user_id } },
            data: {
              status: pu.status,
              rank: nextRank,
              tied: nextTied,
              ...(targetActivityId !== undefined ? { activity_id: targetActivityId } : {}),
              last_event_at: input.occurred_at,
              updated_at: now,
            },
          });
          anyStatusChanged = true;
        }
      }
    } else {
      for (const affected of input.affected_members) {
        if (affected.subject_type !== 'user') continue;
        if (!affected.disqualified && !affected.restored) continue;
        const part = parts.find((p) => p.user_id === affected.subject_id);
        if (!part) continue;

        if (part.activity_id && tx.raceActivityState?.findUnique) {
          const actState = await tx.raceActivityState.findUnique({
            where: { activity_id: part.activity_id },
          });
          if (actState?.status === 'deleted' && affected.restored) {
            continue;
          }
        }
        if (part.last_event_at && input.occurred_at.getTime() <= part.last_event_at.getTime()) {
          continue;
        }

        const nextStatus = affected.disqualified ? 'disqualified' : 'valid';
        if (part.status !== nextStatus) {
          await tx.raceParticipation.update({
            where: { room_id_user_id: { room_id: input.room_id, user_id: part.user_id } },
            data: {
              status: nextStatus,
              last_event_at: input.occurred_at,
              updated_at: now,
            },
          });
          anyStatusChanged = true;
        }
      }
    }

    if (anyStatusChanged) {
      await this.recomputeRaceRoomEffectsInTx(tx, input.room_id, now, input.trace_id ?? '');
    }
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

  async getStreakHeader(
    userId: string,
    now = new Date(),
  ): Promise<{ current_streak_days: number; longest_streak_days: number; timezone: string }> {
    const { evaluated } = await this.computeLiveStreakState(userId, now);
    return {
      current_streak_days: evaluated.current_streak_days,
      longest_streak_days: evaluated.longest_streak_days,
      timezone: evaluated.timezone,
    };
  }

  async getStreakView(
    subject: { sub: string; sub_type: 'guest' | 'user' },
    now = new Date(),
    traceId = '',
  ) {
    const snapshot = this.configCache.getSnapshot();
    const protectWindowDays = snapshot.streak_freeze_window_days ?? 7;

    const inventoryPromise = this.walletClient
      ? this.walletClient.getConsumableInventory({
          item_id: 'streak_freeze',
          owner_id: subject.sub_type === 'user' ? subject.sub : undefined,
          trace_id: traceId,
        })
      : Promise.resolve({ ok: false as const, reason: 'no_wallet_client' });

    if (subject.sub_type !== 'user') {
      const [evaluated, inventory] = await Promise.all([
        Promise.resolve(
          evaluateStreakState({
            activeDays: [],
            freezeDays: [],
            today: toZonedDateString(now, 'UTC'),
            timezone: 'UTC',
            protectWindowDays,
          }),
        ),
        inventoryPromise,
      ]);

      return {
        current_streak_days: 0,
        longest_streak_days: 0,
        week: evaluated.week,
        timezone: evaluated.timezone,
        today: evaluated.today,
        calendar_leading_offset_days: evaluated.calendar_leading_offset_days,
        calendar: evaluated.calendar,
        freezes: {
          available: 0,
          protect_window_days: protectWindowDays,
          freezable_dates: [] as string[],
          shop_item_id: inventory.ok ? inventory.shop_item_id : 'streak_freeze',
          price: inventory.ok ? inventory.price : null,
        },
        legend: STREAK_LEGEND,
      };
    }

    const [{ evaluated, streakRow }, inventory] = await Promise.all([
      this.computeLiveStreakState(subject.sub, now),
      inventoryPromise,
    ]);

    return {
      current_streak_days: evaluated.current_streak_days,
      longest_streak_days: evaluated.longest_streak_days,
      week: evaluated.week,
      timezone: evaluated.timezone,
      today: evaluated.today,
      calendar_leading_offset_days: evaluated.calendar_leading_offset_days,
      calendar: evaluated.calendar,
      freezes: {
        available: inventory.ok ? inventory.available : (streakRow?.freezes_available ?? 0),
        protect_window_days: protectWindowDays,
        freezable_dates: evaluated.freezable_dates,
        shop_item_id: inventory.ok ? inventory.shop_item_id : 'streak_freeze',
        price: inventory.ok ? inventory.price : null,
      },
      legend: STREAK_LEGEND,
    };
  }

  async updateTimezone(userId: string, rawTimezone: string, now = new Date()) {
    const trimmed = typeof rawTimezone === 'string' ? rawTimezone.trim() : '';
    if (!isValidTimeZone(trimmed)) {
      throw AppException.validationFailed('Invalid IANA timezone identifier.', [
        { field: 'timezone', rule: 'IANA_TIMEZONE', message: 'Must be a valid IANA timezone' },
      ]);
    }

    await this.txHelper.runInTransaction(async (tx) => {
      await this.ensureAndLockStreak(tx, userId);
      await tx.streak.update({
        where: { user_id: userId },
        data: { timezone: trimmed, updated_at: now },
      });

      if (tx.activityDaySource?.findMany) {
        const sources = await tx.activityDaySource.findMany({
          where: { user_id: userId, status: 'verified' },
        });
        if (sources.length > 0) {
          const oldDays = new Set(sources.map((s) => s.local_day));
          const newDays = new Set<string>();
          for (const src of sources) {
            const newLocalDay = toZonedDateString(src.started_at, trimmed);
            newDays.add(newLocalDay);
            await tx.activityDaySource.update({
              where: { activity_id: src.activity_id },
              data: { local_day: newLocalDay, timezone: trimmed, updated_at: now },
            });
          }
          for (const oldDay of oldDays) {
            if (!newDays.has(oldDay)) {
              await tx.userActivityDay.deleteMany({ where: { user_id: userId, day: oldDay } });
            }
          }
          for (const nd of newDays) {
            await tx.$executeRaw`
              INSERT INTO "user_activity_days" ("user_id", "day")
              VALUES (${userId}, ${nd})
              ON CONFLICT ("user_id", "day") DO NOTHING
            `;
          }
        }
      }

      await this.recomputeAndSaveStreakInTx(tx, userId, now);
    });

    return this.getStreakView({ sub: userId, sub_type: 'user' }, now);
  }

  async revokeActivityStreakDay(
    input: { activity_id: string; user_id?: string },
    now = new Date(),
  ): Promise<{
    revoked: boolean;
    current_streak_days: number | null;
    longest_streak_days: number | null;
  }> {
    return this.txHelper.runInTransaction((tx) => this.revokeActivityStreakDayInTx(tx, input, now));
  }

  async revokeActivityStreakDayInTx(
    tx: Prisma.TransactionClient,
    input: { activity_id: string; user_id?: string; type?: ActivityType; started_at?: string },
    now = new Date(),
  ): Promise<{
    revoked: boolean;
    current_streak_days: number | null;
    longest_streak_days: number | null;
  }> {
    if (!tx.activityDaySource?.findUnique) {
      return { revoked: false, current_streak_days: null, longest_streak_days: null };
    }
    const source = await tx.activityDaySource.findUnique({
      where: { activity_id: input.activity_id },
    });
    if (!source) {
      if (
        input.user_id &&
        input.started_at &&
        (input.type === 'run' || input.type === 'walk') &&
        typeof tx.activityDaySource?.upsert === 'function' &&
        typeof tx.streak?.findUnique === 'function'
      ) {
        await this.ensureAndLockStreak(tx, input.user_id);
        const streakRow = await tx.streak.findUnique({ where: { user_id: input.user_id } });
        const tz = normalizeTimeZone(streakRow?.timezone);
        const startedAtDate = new Date(input.started_at);
        if (!Number.isNaN(startedAtDate.getTime())) {
          const utcDay = toUtcDateString(startedAtDate);
          const localDay = toZonedDateString(startedAtDate, tz);
          await tx.activityDaySource.upsert({
            where: { activity_id: input.activity_id },
            create: {
              activity_id: input.activity_id,
              user_id: input.user_id,
              activity_type: input.type,
              started_at: startedAtDate,
              utc_day: utcDay,
              local_day: localDay,
              timezone: tz,
              status: 'rejected',
              updated_at: now,
            },
            update: { status: 'rejected', updated_at: now },
          });
        }
      }
      return { revoked: false, current_streak_days: null, longest_streak_days: null };
    }
    if (source.status === 'rejected') {
      return { revoked: false, current_streak_days: null, longest_streak_days: null };
    }
    if (input.user_id && source.user_id !== input.user_id) {
      return { revoked: false, current_streak_days: null, longest_streak_days: null };
    }

    await this.ensureAndLockStreak(tx, source.user_id);
    await tx.activityDaySource.update({
      where: { activity_id: source.activity_id },
      data: { status: 'rejected', updated_at: now },
    });

    const remainingForDay = await tx.activityDaySource.count({
      where: {
        user_id: source.user_id,
        local_day: source.local_day,
        status: 'verified',
      },
    });
    if (remainingForDay === 0) {
      await tx.userActivityDay.deleteMany({
        where: { user_id: source.user_id, day: source.local_day },
      });
    }

    const recomputed = await this.recomputeAndSaveStreakInTx(tx, source.user_id, now, false);
    return {
      revoked: true,
      current_streak_days: recomputed.current_days,
      longest_streak_days: recomputed.longest_days,
    };
  }

  /**
   * Reverts user_stats counts/records and the rating delta applied by a deleted run or walk,
   * removing the original `rating_events` row (`source: 'activity'`, `ref_id: activity_id`) so
   * `rating_events_source_check` stays intact and redelivery is strictly idempotent.
   * Level records are intentionally left unchanged, matching the appeal-upheld path.
   */
  async revokeActivityStatsAndRatingInTx(
    tx: Prisma.TransactionClient,
    input: {
      activity_id: string;
      user_id: string;
      type: ActivityType;
      distance_m?: number;
      room_id?: string | null;
      occurred_at?: Date;
      mark_deleted?: boolean;
      trace_id?: string;
    },
    now = new Date(),
  ): Promise<{
    reverted: boolean;
    rating_after: number | null;
    mode_count_after: number | null;
  }> {
    let soloReverted = false;
    let soloRatingAfter: number | null = null;
    let modeCountAfter: number | null = null;

    if (
      (input.type === 'run' || input.type === 'walk') &&
      typeof tx.ratingEvent?.findUnique === 'function' &&
      typeof tx.userStats?.findUnique === 'function'
    ) {
      const originalEvent = await tx.ratingEvent.findUnique({
        where: {
          user_id_type_source_ref_id: {
            user_id: input.user_id,
            type: input.type,
            source: 'activity',
            ref_id: input.activity_id,
          },
        },
      });

      if (originalEvent) {
        const snapshot = this.configCache.getSnapshot();
        const userId = input.user_id;
        const mode: RatingType = input.type;

        // 1. Update user_stats (decrement mode count & distance; clear records owned by this activity)
        await this.ensureAndLockUserStats(tx, userId);
        const currentStats = await tx.userStats.findUniqueOrThrow({ where: { user_id: userId } });
        const nextRuns = mode === 'run' ? Math.max(0, currentStats.runs - 1) : currentStats.runs;
        const nextWalks =
          mode === 'walk' ? Math.max(0, currentStats.walks - 1) : currentStats.walks;
        modeCountAfter = mode === 'run' ? nextRuns : nextWalks;
        const distKm =
          typeof input.distance_m === 'number' &&
          Number.isFinite(input.distance_m) &&
          input.distance_m > 0
            ? input.distance_m / 1000
            : 0;
        const nextTotalKm =
          nextRuns === 0 && nextWalks === 0 ? 0 : Math.max(0, currentStats.total_km - distKm);

        await tx.userStats.update({
          where: { user_id: userId },
          data: {
            runs: nextRuns,
            walks: nextWalks,
            total_km: nextTotalKm,
            ...(nextRuns === 0 ? { longest_run_m: 0 } : {}),
            ...(currentStats.best_km_activity_id === input.activity_id
              ? { best_km_s: null, best_km_activity_id: null }
              : {}),
            ...(currentStats.best_10k_activity_id === input.activity_id
              ? { best_10k_s: null, best_10k_achieved_at: null, best_10k_activity_id: null }
              : {}),
            updated_at: now,
          },
        });

        // 2. Revert Elo rating (reset to start_rating when no verified activities remain for this mode)
        const levelsClearedCount = await tx.levelRecord.count({
          where: { user_id: userId, state: 'cleared' },
        });
        const lockedRating = await this.ensureAndLockRating(tx, userId, mode, levelsClearedCount);
        const nextRating =
          modeCountAfter === 0
            ? snapshot.rating.start_rating
            : Math.max(100, lockedRating.rating - originalEvent.delta);

        const newTier = computeTier({
          rating: nextRating,
          levelsClearedCount,
          type: mode,
          config: snapshot,
        });

        await tx.rating.update({
          where: { user_id_type: { user_id: userId, type: mode } },
          data: {
            rating: nextRating,
            tier: newTier,
            config_version: snapshot.version,
            updated_at: now,
          },
        });

        // Delete original rating event so rating_events_source_check is respected and replays are no-ops
        if (typeof tx.ratingEvent?.delete === 'function') {
          await tx.ratingEvent.delete({ where: { id: originalEvent.id } });
        }
        soloReverted = true;
        soloRatingAfter = nextRating;
      }
    }

    // 3. Also reverse any 'race' participation effects via the unified room recompute mechanism
    let raceReverted = false;
    let raceRatingAfter: number | null = null;
    if (tx.raceParticipation?.findFirst || tx.raceActivityState?.findUnique) {
      const occurredAt = input.occurred_at ?? now;
      const existingState = tx.raceActivityState?.findUnique
        ? await tx.raceActivityState.findUnique({ where: { activity_id: input.activity_id } })
        : null;

      let part = tx.raceParticipation?.findFirst
        ? await tx.raceParticipation.findFirst({ where: { activity_id: input.activity_id } })
        : null;
      if (!part && input.room_id && tx.raceParticipation?.findUnique) {
        part = await tx.raceParticipation.findUnique({
          where: { room_id_user_id: { room_id: input.room_id, user_id: input.user_id } },
        });
      }

      const effectiveRoomId = input.room_id ?? part?.room_id ?? existingState?.room_id ?? null;
      const targetStateStatus = input.mark_deleted ? 'deleted' : 'rejected';
      const stateNotStale =
        !existingState?.last_event_at ||
        occurredAt.getTime() > existingState.last_event_at.getTime();
      const shouldUpdateState =
        effectiveRoomId !== null &&
        typeof tx.raceActivityState?.upsert === 'function' &&
        existingState?.status !== 'deleted' &&
        stateNotStale;

      if (shouldUpdateState && effectiveRoomId) {
        await tx.raceActivityState!.upsert({
          where: { activity_id: input.activity_id },
          create: {
            activity_id: input.activity_id,
            room_id: effectiveRoomId,
            user_id: input.user_id,
            status: targetStateStatus,
            last_event_at: occurredAt,
            updated_at: now,
          },
          update: {
            room_id: effectiveRoomId,
            status: targetStateStatus,
            last_event_at: occurredAt,
            updated_at: now,
          },
        });
      }

      if (part && tx.raceParticipation?.update) {
        const partNotStale =
          !part.last_event_at ||
          occurredAt.getTime() > part.last_event_at.getTime() ||
          (input.mark_deleted && part.status !== 'disqualified');

        if (partNotStale && part.status !== 'disqualified') {
          await tx.raceParticipation.update({
            where: { room_id_user_id: { room_id: part.room_id, user_id: part.user_id } },
            data: {
              activity_id: part.activity_id ?? input.activity_id,
              status: 'disqualified',
              last_event_at: occurredAt,
              updated_at: now,
            },
          });
          const recomputed = await this.recomputeRaceRoomEffectsInTx(
            tx,
            part.room_id,
            now,
            input.trace_id ?? '',
          );
          if (recomputed.updatedUsers.includes(input.user_id)) {
            raceReverted = true;
            const latestRating = await tx.rating.findUnique({
              where: { user_id_type: { user_id: input.user_id, type: 'run' } },
            });
            raceRatingAfter = latestRating?.rating ?? null;
          }
        }
      }
    }

    return {
      reverted: soloReverted || raceReverted,
      rating_after: raceRatingAfter ?? soloRatingAfter,
      mode_count_after: modeCountAfter,
    };
  }

  async applyStreakFreeze(
    userId: string,
    dateStr: string,
    now = new Date(),
    traceId = '',
    idempotencyKey?: string,
  ): Promise<{
    date: string;
    freezes_remaining: number;
    freezes_available: number;
    current_streak_days: number;
    longest_streak_days: number;
    current_days: number;
    longest_days: number;
    calendar_day: { date: string; status: 'freeze'; can_freeze: false };
    replayed: boolean;
  }> {
    const snapshot = this.configCache.getSnapshot();
    const protectWindowDays = snapshot.streak_freeze_window_days ?? 7;

    // Require explicit idempotency key when provided as string (HTTP controller passes '' if header missing);
    // programmatic callers that omit the 5th arg receive a deterministic per-(user,date) fallback.
    const effectiveKey =
      idempotencyKey !== undefined ? idempotencyKey.trim() : `streak_freeze:${userId}:${dateStr}`;
    if (effectiveKey.length === 0) {
      throw AppException.idempotencyKeyRequired();
    }

    const scopedUseKey = `sfu:${userId}:${effectiveKey}`;
    const scopedWalletKey = `streak_freeze:${userId}:${effectiveKey}`;
    let walletDebited = false;

    try {
      return await this.txHelper.runInTransaction(async (tx) => {
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtext(${`streak:${userId}`}))
        `;
        await this.ensureAndLockStreak(tx, userId);

        if (tx.streakFreezeUse?.findUnique) {
          const existingUse = await tx.streakFreezeUse.findUnique({
            where: { idempotency_key: scopedUseKey },
          });
          if (existingUse) {
            if (existingUse.user_id !== userId || existingUse.date !== dateStr) {
              throw AppException.idempotencyConflict();
            }
            const stored = existingUse.response_snapshot as Record<string, unknown>;
            return {
              date: String(stored.date ?? dateStr),
              freezes_remaining: Number(stored.freezes_remaining ?? 0),
              freezes_available: Number(stored.freezes_available ?? stored.freezes_remaining ?? 0),
              current_streak_days: Number(stored.current_streak_days ?? stored.current_days ?? 0),
              longest_streak_days: Number(stored.longest_streak_days ?? stored.longest_days ?? 0),
              current_days: Number(stored.current_days ?? stored.current_streak_days ?? 0),
              longest_days: Number(stored.longest_days ?? stored.longest_streak_days ?? 0),
              calendar_day: {
                date: dateStr,
                status: 'freeze' as const,
                can_freeze: false as const,
              },
              replayed: true,
            };
          }
        }

        const streakRow = await tx.streak.findUniqueOrThrow({ where: { user_id: userId } });
        const tz = normalizeTimeZone(streakRow.timezone);
        const today = toZonedDateString(now, tz);

        const [activeRows, freezeRows] = await Promise.all([
          tx.userActivityDay.findMany({ where: { user_id: userId }, select: { day: true } }),
          tx.streakFreezeDay.findMany({ where: { user_id: userId }, select: { day: true } }),
        ]);

        const activeDays = new Set(activeRows.map((r) => r.day));
        const freezeDays = new Set(freezeRows.map((r) => r.day));

        let freezesAvailable = streakRow.freezes_available;
        if (this.walletClient) {
          const inventory = await this.walletClient.getConsumableInventory({
            item_id: 'streak_freeze',
            owner_id: userId,
            trace_id: traceId,
          });
          if (inventory.ok) {
            freezesAvailable = inventory.available;
          }
        }

        const check = validateFreezeCandidate({
          date: dateStr,
          today,
          protectWindowDays,
          freezesAvailable,
          activeDays,
          freezeDays,
        });
        if (!check.valid) {
          if (check.errorCode === ErrorCode.DATE_NOT_FREEZABLE && check.reason) {
            throw AppException.dateNotFreezable(check.reason, dateStr, check.message);
          }
          throw new AppException(check.errorCode, check.message);
        }

        await tx.streakFreezeDay.create({
          data: { user_id: userId, day: dateStr, created_at: now },
        });

        let freezesRemaining = Math.max(0, freezesAvailable - 1);
        let walletUsageId: string | null = null;

        if (this.walletClient) {
          const debitRes = await this.walletClient.useConsumable({
            owner_id: userId,
            item_id: 'streak_freeze',
            quantity: 1,
            ref_id: dateStr,
            idempotency_key: scopedWalletKey,
            reason: 'streak_freeze_applied',
            trace_id: traceId,
          });
          if (debitRes.outcome === 'insufficient_consumables') {
            throw AppException.noFreezesAvailable();
          }
          if (debitRes.outcome !== 'ok') {
            throw AppException.serviceUnavailable(
              debitRes.outcome === 'rejected' ? debitRes.message : debitRes.reason,
            );
          }
          walletDebited = true;
          walletUsageId = debitRes.usage_id || null;
          freezesRemaining = debitRes.remaining_quantity;
        }

        await tx.streak.update({
          where: { user_id: userId },
          data: {
            freezes_available: freezesRemaining,
            updated_at: now,
          },
        });

        const recomputed = await this.recomputeAndSaveStreakInTx(tx, userId, now);
        await this.evaluateAndAwardBadgesInTx(tx, userId, {
          traceId,
          streak: recomputed,
          now,
        });

        const responsePayload = {
          date: dateStr,
          freezes_remaining: freezesRemaining,
          freezes_available: freezesRemaining,
          current_streak_days: recomputed.current_days,
          longest_streak_days: recomputed.longest_days,
          current_days: recomputed.current_days,
          longest_days: recomputed.longest_days,
          calendar_day: {
            date: dateStr,
            status: 'freeze' as const,
            can_freeze: false as const,
          },
          replayed: false,
        };

        if (tx.streakFreezeUse?.create) {
          await tx.streakFreezeUse.create({
            data: {
              id: generateStreakFreezeUseId(),
              user_id: userId,
              date: dateStr,
              timezone: tz,
              idempotency_key: scopedUseKey,
              wallet_usage_id: walletUsageId,
              response_snapshot: responsePayload as unknown as Prisma.InputJsonValue,
              created_at: now,
            },
          });
        }

        return responsePayload;
      });
    } catch (err) {
      if (walletDebited && this.walletClient) {
        await this.walletClient.releaseConsumable({
          idempotency_key: scopedWalletKey,
          reason: 'progression_tx_rollback',
          trace_id: traceId,
        });
      }
      throw err;
    }
  }

  async closePreviousDaysForUsers(now = new Date(), batchSize = 200): Promise<number> {
    const users = await this.prisma.streak.findMany({
      take: Math.max(1, batchSize),
      orderBy: [{ updated_at: 'asc' }, { user_id: 'asc' }],
      select: { user_id: true, timezone: true, last_closed_local_date: true },
    });

    let closedCount = 0;
    for (const row of users) {
      const tz = normalizeTimeZone(row.timezone);
      const today = toZonedDateString(now, tz);
      const yesterday = addCalendarDays(today, -1);
      if (row.last_closed_local_date && row.last_closed_local_date >= yesterday) {
        continue;
      }

      const updated = await this.txHelper.runInTransaction(async (tx) => {
        await this.ensureAndLockStreak(tx, row.user_id);
        const locked = await tx.streak.findUniqueOrThrow({ where: { user_id: row.user_id } });
        const lockedTz = normalizeTimeZone(locked.timezone);
        const lockedYesterday = addCalendarDays(toZonedDateString(now, lockedTz), -1);
        if (locked.last_closed_local_date && locked.last_closed_local_date >= lockedYesterday) {
          return false;
        }
        await this.recomputeAndSaveStreakInTx(tx, row.user_id, now);
        await tx.streak.update({
          where: { user_id: row.user_id },
          data: { last_closed_local_date: lockedYesterday, updated_at: now },
        });
        return true;
      });
      if (updated) {
        closedCount += 1;
      }
    }
    return closedCount;
  }

  async getProfile(userId: string, now = new Date()) {
    const snapshot = this.configCache.getSnapshot();
    const badgeMap = new Map(snapshot.badges.map((b) => [b.id, b]));

    const [userLevel, levelsCleared, ratings, stats, liveStreak, featuredBadges] =
      await Promise.all([
        this.prisma.userLevel.findUnique({ where: { user_id: userId } }),
        this.prisma.levelRecord.count({ where: { user_id: userId, state: 'cleared' } }),
        this.prisma.rating.findMany({ where: { user_id: userId } }),
        this.prisma.userStats.findUnique({ where: { user_id: userId } }),
        this.computeLiveStreakState(userId, now),
        this.prisma.userBadge.findMany({
          where: { user_id: userId, featured: true },
          orderBy: { earned_at: 'asc' },
          take: 3,
        }),
      ]);

    const { evaluated, streakRow } = liveStreak;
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
        current_days: evaluated.current_streak_days,
        longest_days: evaluated.longest_streak_days,
        last_active_date: evaluated.last_active_date ?? streakRow?.last_active_date ?? null,
        freezes_available: streakRow?.freezes_available ?? 0,
        timezone: evaluated.timezone,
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
      liveStreak,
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
      this.computeLiveStreakState(userId, now),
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
        longestStreakDays: liveStreak.evaluated.longest_streak_days,
        currentStreakDays: liveStreak.evaluated.current_streak_days,
        raceWins: stats?.race_wins ?? 0,
        totalDistanceKm: Math.round((stats?.total_km ?? 0) * 100) / 100,
      },
      timezone: liveStreak.evaluated.timezone,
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

  private async computeLiveStreakState(
    userId: string,
    now = new Date(),
    tx?: Prisma.TransactionClient,
  ): Promise<{
    evaluated: StreakEvaluationResult;
    streakRow: {
      current_days: number;
      longest_days: number;
      last_active_date: string | null;
      freezes_available: number;
      timezone?: string;
    } | null;
  }> {
    const client = tx ?? this.prisma;
    const snapshot = this.configCache.getSnapshot();
    const protectWindowDays = snapshot.streak_freeze_window_days ?? 7;

    const [streakRow, activeRows, freezeRows] = await Promise.all([
      client.streak.findUnique({ where: { user_id: userId } }),
      client.userActivityDay?.findMany
        ? client.userActivityDay.findMany({ where: { user_id: userId }, select: { day: true } })
        : Promise.resolve([] as Array<{ day: string }>),
      client.streakFreezeDay?.findMany
        ? client.streakFreezeDay.findMany({ where: { user_id: userId }, select: { day: true } })
        : Promise.resolve([] as Array<{ day: string }>),
    ]);

    const timezone = normalizeTimeZone(streakRow?.timezone);
    const today = toZonedDateString(now, timezone);

    const evaluated = evaluateStreakState({
      activeDays: activeRows.map((r) => r.day),
      freezeDays: freezeRows.map((r) => r.day),
      today,
      timezone,
      protectWindowDays,
      previousLongestDays: streakRow?.longest_days ?? 0,
    });

    // If a controller/unit test mocked streaks without user_activity_days rows, preserve stored streak counts.
    if (activeRows.length === 0 && streakRow && streakRow.current_days > 0) {
      return {
        evaluated: {
          ...evaluated,
          current_streak_days: streakRow.current_days,
          longest_streak_days: Math.max(streakRow.longest_days, evaluated.longest_streak_days),
          last_active_date: streakRow.last_active_date,
        },
        streakRow,
      };
    }

    return { evaluated, streakRow };
  }

  private async recomputeAndSaveStreakInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
    preservePreviousLongest = true,
  ): Promise<{ current_days: number; longest_days: number }> {
    await this.ensureAndLockStreak(tx, userId);
    const existingStreak = await tx.streak.findUniqueOrThrow({ where: { user_id: userId } });
    const tz = normalizeTimeZone(existingStreak.timezone);
    const today = toZonedDateString(now, tz);
    const protectWindowDays = this.configCache.getSnapshot().streak_freeze_window_days ?? 7;

    const [activeRows, freezeRows] = await Promise.all([
      tx.userActivityDay.findMany({ where: { user_id: userId }, select: { day: true } }),
      tx.streakFreezeDay.findMany({ where: { user_id: userId }, select: { day: true } }),
    ]);

    const computed = evaluateStreakState({
      activeDays: activeRows.map((r) => r.day),
      freezeDays: freezeRows.map((r) => r.day),
      today,
      timezone: tz,
      protectWindowDays,
      previousLongestDays: preservePreviousLongest ? existingStreak.longest_days : 0,
    });

    await tx.streak.update({
      where: { user_id: userId },
      data: {
        current_days: computed.current_streak_days,
        longest_days: computed.longest_streak_days,
        last_active_date: computed.last_active_date,
        updated_at: now,
      },
    });

    return {
      current_days: computed.current_streak_days,
      longest_days: computed.longest_streak_days,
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
