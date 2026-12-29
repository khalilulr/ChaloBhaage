import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { ProgressionEventsHandler } from './progression-events.handler';

describe('progression-service activity.deleted handling', () => {
  it('revokes streak day, syncs area ranks/leaderboard, and invalidates rank cache once', async () => {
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
    expect(progressionService.revokeActivityStreakDayInTx).toHaveBeenCalledWith(
      {},
      { activity_id: 'a_1', user_id: 'u_alice' },
    );
    expect(areaRanksService.syncUserRankingsInTx).toHaveBeenCalledTimes(1);
    expect(areaRanksService.syncUserRankingsInTx).toHaveBeenCalledWith({}, 'u_alice');
    expect(rankCache.invalidateUser).toHaveBeenCalledTimes(1);
    expect(rankCache.invalidateUser).toHaveBeenCalledWith('u_alice');
  });
});
