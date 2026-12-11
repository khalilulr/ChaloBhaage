import { MetricsService } from '../../common/metrics/metrics.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { SubscriptionPersistenceService } from '../subscriptions/subscription-persistence.service';
import { SubscriptionJobsService } from './subscription-jobs.service';

describe('SubscriptionJobsService (expiry job)', () => {
  it('expires active/grace subscriptions past current_period_end and emits once', async () => {
    const now = new Date('2026-12-09T12:00:00.000Z');
    const expiredRows = [
      { id: 'sub_1', user_id: 'u_1' },
      { id: 'sub_2', user_id: 'u_1' },
      { id: 'sub_3', user_id: 'u_2' },
    ];

    let queryCalls = 0;
    const tx = {
      $queryRaw: jest.fn(async () => {
        queryCalls += 1;
        if (queryCalls === 1 || queryCalls === 3) {
          return [{ acquired: true }];
        }
        if (queryCalls === 2) {
          return expiredRows;
        }
        return [];
      }),
    };

    const txHelper = {
      runInTransaction: jest.fn(async <T>(fn: (t: unknown) => Promise<T>) => fn(tx)),
    } as unknown as TransactionHelper;

    const persistence = {
      recomputeUserPremiumInTx: jest
        .fn()
        .mockResolvedValueOnce({ premium: false, premium_until: null, event_emitted: true })
        .mockResolvedValueOnce({ premium: true, premium_until: new Date(), event_emitted: false }),
    } as unknown as SubscriptionPersistenceService;

    const metrics = new MetricsService();
    const service = new SubscriptionJobsService(
      {} as PrismaService,
      txHelper,
      persistence,
      metrics,
    );

    const first = await service.runExpiryJob(now);
    expect(first).toEqual({
      skipped: false,
      expiredCount: 3,
      affectedUsers: 2,
      eventsEmitted: 1,
    });
    expect(persistence.recomputeUserPremiumInTx).toHaveBeenCalledTimes(2);

    // Second run finds 0 newly expired subscriptions and emits 0 events
    const second = await service.runExpiryJob(now);
    expect(second).toEqual({
      skipped: false,
      expiredCount: 0,
      affectedUsers: 0,
      eventsEmitted: 0,
    });
  });

  it('skips run when advisory lock is held by another replica', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ acquired: false }]),
    };
    const txHelper = {
      runInTransaction: jest.fn(async <T>(fn: (t: unknown) => Promise<T>) => fn(tx)),
    } as unknown as TransactionHelper;

    const persistence = {
      recomputeUserPremiumInTx: jest.fn(),
    } as unknown as SubscriptionPersistenceService;

    const service = new SubscriptionJobsService(
      {} as PrismaService,
      txHelper,
      persistence,
      new MetricsService(),
    );

    const res = await service.runExpiryJob();
    expect(res).toEqual({ skipped: true, expiredCount: 0, affectedUsers: 0, eventsEmitted: 0 });
    expect(persistence.recomputeUserPremiumInTx).not.toHaveBeenCalled();
  });
});
