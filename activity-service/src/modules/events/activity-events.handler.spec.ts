import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { ActivityRepository } from '../../repositories/activity.repository.interface';
import { ObjectCleanupRepository } from '../../repositories/object-cleanup.repository.interface';
import { OutboxRepository } from '../../repositories/outbox.repository.interface';
import { OutcomeRepository } from '../../repositories/outcome.repository.interface';
import { ProcessedEventsRepository } from '../../repositories/processed-events.repository.interface';
import { TrackStorage } from '../tracks/track-storage.interface';
import { ActivityEventsHandler } from './activity-events.handler';
import { ContractValidatorService } from './contract-validator.service';

describe('ActivityEventsHandler (coins.credited)', () => {
  const baseEnvelope = {
    event_id: 'ev_coins_01',
    type: 'coins.credited',
    version: 1,
    occurred_at: '2026-12-12T08:00:00.000Z',
    producer: 'wallet-service',
    trace_id: 'trace-coins-01',
  };

  function createHarness() {
    const fakeTx = {} as Prisma.TransactionClient;
    const activityRepo = {
      findById: jest.fn(),
    } as unknown as jest.Mocked<Pick<ActivityRepository, 'findById'>>;

    const outcomeRepo = {
      upsertCoinsAwarded: jest.fn(),
    } as unknown as jest.Mocked<Pick<OutcomeRepository, 'upsertCoinsAwarded'>>;

    const processedRepo = {
      runOnce: jest.fn(
        async (_eventId: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
          const result = await fn(fakeTx);
          return { executed: true, result };
        },
      ),
    } as unknown as jest.Mocked<Pick<ProcessedEventsRepository, 'runOnce'>>;

    const handler = new ActivityEventsHandler(
      { mergeBatchSize: 100 } as AppConfig,
      new ContractValidatorService(),
      activityRepo as unknown as ActivityRepository,
      outcomeRepo as unknown as OutcomeRepository,
      {} as OutboxRepository,
      processedRepo as unknown as ProcessedEventsRepository,
      {} as ObjectCleanupRepository,
      {} as TrackStorage,
    );

    return { handler, fakeTx, activityRepo, outcomeRepo, processedRepo };
  }

  it('accepts and safely ignores coins.credited with ref_id null (admin adjustment)', async () => {
    const { handler, activityRepo, outcomeRepo, processedRepo } = createHarness();

    await expect(
      handler.handleEnvelope('coins.credited', {
        ...baseEnvelope,
        payload: {
          amount: 5000,
          reason: 'adjustment',
          ref_id: null,
          balance: 5000,
          user_id: 'u_x',
          ledger_id: 'l_x',
          owner_type: 'user',
        },
      }),
    ).resolves.toBeUndefined();

    expect(processedRepo.runOnce).toHaveBeenCalledWith('ev_coins_01', expect.any(Function));
    expect(activityRepo.findById).not.toHaveBeenCalled();
    expect(outcomeRepo.upsertCoinsAwarded).not.toHaveBeenCalled();
  });

  it('records coins_awarded when coins.credited has a string a_ activity ref_id', async () => {
    const { handler, fakeTx, activityRepo, outcomeRepo, processedRepo } = createHarness();
    activityRepo.findById.mockResolvedValue({ id: 'a_run_01' } as never);
    outcomeRepo.upsertCoinsAwarded.mockResolvedValue({
      activity_id: 'a_run_01',
      coins_awarded: 40,
      level_cleared: null,
      new_level: null,
      updated_at: new Date(),
    });

    await handler.handleEnvelope('coins.credited', {
      ...baseEnvelope,
      event_id: 'ev_coins_02',
      payload: {
        amount: 40,
        reason: 'activity_verified',
        ref_id: 'a_run_01',
        balance: 240,
        user_id: 'u_x',
        ledger_id: 'l_run_01',
        owner_type: 'user',
      },
    });

    expect(processedRepo.runOnce).toHaveBeenCalledWith('ev_coins_02', expect.any(Function));
    expect(activityRepo.findById).toHaveBeenCalledWith('a_run_01', true, fakeTx);
    expect(outcomeRepo.upsertCoinsAwarded).toHaveBeenCalledWith('a_run_01', 40, fakeTx);
  });

  it('safely ignores coins.credited with non-activity string ref_id', async () => {
    const { handler, activityRepo, outcomeRepo, processedRepo } = createHarness();

    await handler.handleEnvelope('coins.credited', {
      ...baseEnvelope,
      event_id: 'ev_coins_03',
      payload: {
        amount: 100,
        reason: 'streak_bonus',
        ref_id: 'streak_bonus_1',
        balance: 340,
        user_id: 'u_x',
        ledger_id: 'l_streak_01',
        owner_type: 'user',
      },
    });

    expect(processedRepo.runOnce).toHaveBeenCalledWith('ev_coins_03', expect.any(Function));
    expect(activityRepo.findById).not.toHaveBeenCalled();
    expect(outcomeRepo.upsertCoinsAwarded).not.toHaveBeenCalled();
  });
});
