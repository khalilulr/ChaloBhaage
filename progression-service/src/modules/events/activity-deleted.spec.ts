import { Prisma } from '@prisma/client';
import { ProgressionService } from '../progression/progression.service';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { ProgressionEventsHandler } from './progression-events.handler';

describe('progression-service activity.deleted handling', () => {
  const sampleConfig = {
    version: 1,
    rating: { start_rating: 1000, k_factor: 20, reference_pace: { run: 360, walk: 720 } },
    tiers: [
      { name: 'newbie', min_rating: 0, min_levels: 0 },
      { name: 'pupil', min_rating: 1100, min_levels: 1 },
    ],
    walk_tier_cap: 'pupil',
  };

  function makeProgressionServiceHarness(opts: {
    stats: {
      user_id: string;
      total_km: number;
      runs: number;
      walks: number;
      longest_run_m: number;
      best_km_s: number | null;
      best_km_activity_id: string | null;
      best_10k_s: number | null;
      best_10k_achieved_at: Date | null;
      best_10k_activity_id: string | null;
    };
    rating: { user_id: string; type: string; rating: number; tier: string };
    ratingEvents: Array<{
      id: string;
      user_id: string;
      type: string;
      source: string;
      ref_id: string;
      delta: number;
      rating_before: number;
      rating_after: number;
    }>;
  }) {
    const events = [...opts.ratingEvents];
    const stats = { ...opts.stats };
    const rating = { ...opts.rating };

    const tx = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ ...rating }]),
      ratingEvent: {
        findUnique: jest.fn(
          async ({
            where,
          }: {
            where: {
              user_id_type_source_ref_id: {
                user_id: string;
                type: string;
                source: string;
                ref_id: string;
              };
            };
          }) => {
            const k = where.user_id_type_source_ref_id;
            return (
              events.find(
                (e) =>
                  e.user_id === k.user_id &&
                  e.type === k.type &&
                  e.source === k.source &&
                  e.ref_id === k.ref_id,
              ) ?? null
            );
          },
        ),
        create: jest.fn(async ({ data }: { data: (typeof events)[number] }) => {
          events.push(data);
          return data;
        }),
        delete: jest.fn(async ({ where }: { where: { id: string } }) => {
          const idx = events.findIndex((e) => e.id === where.id);
          if (idx >= 0) events.splice(idx, 1);
          return {};
        }),
      },
      userStats: {
        findUnique: jest.fn(async () => ({ ...stats })),
        findUniqueOrThrow: jest.fn(async () => ({ ...stats })),
        create: jest.fn(async () => ({ ...stats })),
        upsert: jest.fn(async () => ({ ...stats })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(stats, data);
          return { ...stats };
        }),
      },
      levelRecord: { count: jest.fn(async () => 0) },
      rating: {
        findUnique: jest.fn(async () => ({ ...rating })),
        create: jest.fn(async () => ({ ...rating })),
        upsert: jest.fn(async () => ({ ...rating })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(rating, data);
          return { ...rating };
        }),
      },
    } as unknown as Prisma.TransactionClient;

    const configCache = { getSnapshot: () => sampleConfig };
    const svc = new ProgressionService({} as never, {} as never, configCache as never, {} as never);

    return { svc, tx, stats, rating, events };
  }

  it('revokes streak day, stats/rating, syncs leaderboard, and invalidates rank cache once', async () => {
    const seen = new Set<string>();
    const processedEvents = {
      runOnce: jest.fn(async (eventId: string, fn: (tx: unknown) => Promise<void>) => {
        if (seen.has(eventId)) return;
        seen.add(eventId);
        await fn({});
      }),
    } as unknown as ProcessedEventsService;

    const progressionService = {
      revokeActivityStreakDayInTx: jest.fn(async () => ({
        revoked: true,
        current_streak_days: 0,
        longest_streak_days: 5,
      })),
      revokeActivityStatsAndRatingInTx: jest.fn(async () => ({
        reverted: true,
        rating_after: 1000,
        mode_count_after: 0,
      })),
    };
    const areaRanksService = {
      syncUserRankingsInTx: jest.fn(async () => undefined),
    };
    const rankCache = {
      invalidateUser: jest.fn(),
    };

    const handler = new ProgressionEventsHandler(
      {} as never,
      new ContractValidatorService(),
      processedEvents,
      {} as never,
      {} as never,
      {} as never,
      progressionService as never,
      {} as never,
      {} as never,
      areaRanksService as never,
      rankCache as never,
    );

    const envelope = {
      event_id: 'ev_a_1_deleted',
      type: 'activity.deleted',
      version: 1,
      occurred_at: '2026-12-20T10:00:00.000Z',
      producer: 'activity-service',
      trace_id: 'tr_1',
      payload: {
        activity_id: 'a_1',
        owner_id: 'u_alice',
        owner_type: 'user',
        type: 'run',
        previous_status: 'verified',
        started_at: '2026-12-20T06:00:00.000Z',
        deleted_at: '2026-12-20T10:00:00.000Z',
      },
    };

    await handler.handleEnvelope('activity.deleted', envelope);
    await handler.handleEnvelope('activity.deleted', envelope);

    expect(progressionService.revokeActivityStreakDayInTx).toHaveBeenCalledTimes(1);
    expect(progressionService.revokeActivityStatsAndRatingInTx).toHaveBeenCalledTimes(1);
    expect(areaRanksService.syncUserRankingsInTx).toHaveBeenCalledTimes(1);
    expect(rankCache.invalidateUser).toHaveBeenCalledTimes(1);
  });

  it('deleting the only verified walk zeroes walks/total_km and resets Elo to start_rating (idempotent)', async () => {
    const { svc, tx, stats, rating, events } = makeProgressionServiceHarness({
      stats: {
        user_id: 'u_walk',
        total_km: 1.5,
        runs: 0,
        walks: 1,
        longest_run_m: 0,
        best_km_s: null,
        best_km_activity_id: null,
        best_10k_s: null,
        best_10k_achieved_at: null,
        best_10k_activity_id: null,
      },
      rating: { user_id: 'u_walk', type: 'walk', rating: 999, tier: 'newbie' },
      ratingEvents: [
        {
          id: 're_walk_1',
          user_id: 'u_walk',
          type: 'walk',
          source: 'activity',
          ref_id: 'a_walk_only',
          delta: -1,
          rating_before: 1000,
          rating_after: 999,
        },
      ],
    });

    const first = await svc.revokeActivityStatsAndRatingInTx(tx, {
      activity_id: 'a_walk_only',
      user_id: 'u_walk',
      type: 'walk',
      distance_m: 1500,
    });
    expect(first).toEqual({ reverted: true, rating_after: 1000, mode_count_after: 0 });
    expect(stats.walks).toBe(0);
    expect(stats.total_km).toBe(0);
    expect(rating.rating).toBe(1000);
    expect(events.some((e) => e.ref_id === 'a_walk_only')).toBe(false);

    // Double delivery (even without processed_events dedupe) changes nothing twice
    const second = await svc.revokeActivityStatsAndRatingInTx(tx, {
      activity_id: 'a_walk_only',
      user_id: 'u_walk',
      type: 'walk',
      distance_m: 1500,
    });
    expect(second.reverted).toBe(false);
    expect(stats.walks).toBe(0);
    expect(rating.rating).toBe(1000);
  });

  it('deleting one of two runs decrements count/distance, clears owned record, and reverts Elo delta', async () => {
    const { svc, tx, stats, rating } = makeProgressionServiceHarness({
      stats: {
        user_id: 'u_runner',
        total_km: 15,
        runs: 2,
        walks: 0,
        longest_run_m: 10000,
        best_km_s: 240,
        best_km_activity_id: 'a_run_2',
        best_10k_s: 2700,
        best_10k_achieved_at: new Date(),
        best_10k_activity_id: 'a_run_2',
      },
      rating: { user_id: 'u_runner', type: 'run', rating: 1042, tier: 'newbie' },
      ratingEvents: [
        {
          id: 're_r1',
          user_id: 'u_runner',
          type: 'run',
          source: 'activity',
          ref_id: 'a_run_1',
          delta: 12,
          rating_before: 1000,
          rating_after: 1012,
        },
        {
          id: 're_r2',
          user_id: 'u_runner',
          type: 'run',
          source: 'activity',
          ref_id: 'a_run_2',
          delta: 30,
          rating_before: 1012,
          rating_after: 1042,
        },
      ],
    });

    const res = await svc.revokeActivityStatsAndRatingInTx(tx, {
      activity_id: 'a_run_2',
      user_id: 'u_runner',
      type: 'run',
      distance_m: 10000,
    });
    expect(res).toEqual({ reverted: true, rating_after: 1012, mode_count_after: 1 });
    expect(stats.runs).toBe(1);
    expect(stats.total_km).toBe(5);
    expect(stats.best_km_s).toBeNull();
    expect(stats.best_10k_s).toBeNull();
    expect(rating.rating).toBe(1012);
  });

  it('routes activity.rejected to revoke path and appeal.resolved overturned to restore path', async () => {
    const seen = new Set<string>();
    const processedEvents = {
      runOnce: jest.fn(async (eventId: string, fn: (tx: unknown) => Promise<void>) => {
        if (seen.has(eventId)) return;
        seen.add(eventId);
        await fn({});
      }),
    } as unknown as ProcessedEventsService;

    const progressionService = {
      revokeActivityStreakDayInTx: jest.fn(async () => ({
        revoked: true,
        current_streak_days: 0,
        longest_streak_days: 1,
      })),
      revokeActivityStatsAndRatingInTx: jest.fn(async () => ({
        reverted: true,
        rating_after: 1200,
        mode_count_after: 0,
      })),
      restoreActivityFromAppealInTx: jest.fn(async () => undefined),
    };
    const areaRanksService = {
      syncUserRankingsInTx: jest.fn(async () => undefined),
    };
    const rankCache = {
      invalidateUser: jest.fn(),
    };

    const handler = new ProgressionEventsHandler(
      {} as never,
      new ContractValidatorService(),
      processedEvents,
      {} as never,
      {} as never,
      {} as never,
      progressionService as never,
      {} as never,
      {} as never,
      areaRanksService as never,
      rankCache as never,
    );

    await handler.handleEnvelope('activity.rejected', {
      event_id: 'ev_rej_race_1',
      type: 'activity.rejected',
      version: 1,
      occurred_at: '2026-12-20T10:00:00.000Z',
      producer: 'verification-service',
      trace_id: 'tr_rej',
      payload: {
        activity_id: 'a_race_1',
        owner_id: 'u_alice',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-20T06:00:00.000Z',
        distance_m: 5000,
        duration_s: 1200,
        avg_pace_s_per_km: 240,
        room_id: 'rm_1',
        risk_level: 'high',
        config_version: 1,
        review_id: 'rv_1',
        source: 'review',
      },
    });
    expect(progressionService.revokeActivityStatsAndRatingInTx).toHaveBeenCalledTimes(1);

    await handler.handleEnvelope('appeal.resolved', {
      event_id: 'ev_app_ov_1',
      type: 'appeal.resolved',
      version: 1,
      occurred_at: '2026-12-20T11:00:00.000Z',
      producer: 'verification-service',
      trace_id: 'tr_ov',
      payload: {
        appeal_id: 'ap_1',
        activity_id: 'a_race_1',
        user_id: 'u_alice',
        outcome: 'overturned',
      },
    });
    expect(progressionService.restoreActivityFromAppealInTx).toHaveBeenCalledTimes(1);
  });
});
