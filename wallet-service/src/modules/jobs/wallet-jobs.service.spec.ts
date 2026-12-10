import { MetricsService } from '../../common/metrics/metrics.service';
import { HoldsService } from '../holds/holds.service';
import { WalletJobsService } from './wallet-jobs.service';

describe('WalletJobsService', () => {
  function setup() {
    const tx = {
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn(),
      reconciliationRun: {
        create: jest.fn(),
        update: jest.fn(),
      },
      balance: {
        findMany: jest.fn(),
      },
    };
    const txHelper = {
      runInTransaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
    };
    const holdsService = {
      expireStaleHoldsInTx: jest.fn().mockResolvedValue(2),
    } as unknown as HoldsService & { expireStaleHoldsInTx: jest.Mock };
    const metrics = new MetricsService();
    const service = new WalletJobsService({} as never, txHelper as never, holdsService, metrics);
    return { tx, holdsService, metrics, service };
  }

  it('skips jobs when advisory lock is held by another instance', async () => {
    const { tx, service } = setup();
    tx.$queryRaw.mockResolvedValue([{ acquired: false }]);

    expect(await service.runHoldExpiryJob()).toEqual({ skipped: true, expiredCount: 0 });
    expect(await service.runReconciliationJob()).toMatchObject({ skipped: true, runId: null });
    expect(await service.runProcessedEventsCleanupJob()).toEqual({
      skipped: true,
      deletedCount: 0,
    });
  });

  it('runs hold expiry, reconciliation mismatch detection (without auto-fix), and processed-events cleanup', async () => {
    const { tx, holdsService, service } = setup();
    const now = new Date('2026-12-09T10:00:00Z');

    // 1. Hold expiry
    tx.$queryRaw.mockResolvedValueOnce([{ acquired: true }]);
    const expiryRes = await service.runHoldExpiryJob(now);
    expect(expiryRes).toEqual({ skipped: false, expiredCount: 2 });
    expect(holdsService.expireStaleHoldsInTx).toHaveBeenCalledWith(tx, now);

    // 2. Reconciliation across batches with mismatch
    tx.$queryRaw
      .mockResolvedValueOnce([{ acquired: true }])
      .mockResolvedValueOnce([{ owner_id: 'u_1' }, { owner_id: 'u_2' }])
      .mockResolvedValueOnce([
        { owner_id: 'u_1', total: 100 },
        { owner_id: 'u_2', total: 50 },
      ])
      .mockResolvedValueOnce([]);
    tx.balance.findMany.mockResolvedValueOnce([
      { owner_id: 'u_1', balance: 100 },
      { owner_id: 'u_2', balance: 999 },
    ]);

    const recRes = await service.runReconciliationJob(now, 2);
    expect(recRes.skipped).toBe(false);
    expect(recRes.ownersChecked).toBe(2);
    expect(recRes.mismatches).toBe(1);
    expect(recRes.detail).toEqual([{ owner_id: 'u_2', balance: 999, ledger_sum: 50, diff: 949 }]);
    expect(tx.reconciliationRun.update).toHaveBeenCalledTimes(1);

    // 3. Processed-events cleanup
    tx.$queryRaw.mockResolvedValueOnce([{ acquired: true }]);
    tx.$executeRaw.mockResolvedValueOnce(7);
    const cleanupRes = await service.runProcessedEventsCleanupJob(now);
    expect(cleanupRes).toEqual({ skipped: false, deletedCount: 7 });
  });
});
