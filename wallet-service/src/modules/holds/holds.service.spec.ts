import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { CoinConfig } from '../../common/config/wallet-config.types';
import { ErrorCode } from '../../common/errors/error-codes';
import { MS_PER_DAY } from '../../domain';
import { LedgerService } from '../ledger/ledger.service';
import { HoldsService } from './holds.service';

const coinConfig: CoinConfig = {
  version: 1,
  min_distance_m: 100,
  base_coins_per_km: { run: 8, walk: 5, treadmill: 4 },
  speed: { mature_runs: 3, gain: 1, min_factor: 0.8, max_factor: 1.5, baseline_alpha: 0.2 },
  tier_multiplier: {
    newbie: 1.0,
    pupil: 1.05,
    specialist: 1.1,
    expert: 1.2,
    master: 1.35,
    grandmaster: 1.5,
  },
  max_coins_per_activity: 1500,
};

describe('HoldsService', () => {
  function setup() {
    const prisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      walletAlias: { findUnique: jest.fn().mockResolvedValue(null) },
      hold: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      },
      ledger: { findUnique: jest.fn().mockResolvedValue(null) },
      paceBaseline: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(),
      },
      ownerTier: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const txHelper = {
      runInTransaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const ledgerService = {
      creditInTx: jest.fn().mockResolvedValue({
        ledger: { id: 'l_1' },
        balance: 40,
        replayed: false,
      }),
      createHeldEntryInTx: jest.fn().mockResolvedValue({ ledger_id: 'l_1' }),
      releaseHeldEntryInTx: jest.fn().mockResolvedValue({ balance: 40, replayed: false }),
      reverseHeldEntryInTx: jest.fn().mockResolvedValue(undefined),
      appendStatusHistoryInTx: jest.fn().mockResolvedValue(undefined),
    } as unknown as LedgerService & { creditInTx: jest.Mock };
    const appConfig = { holdExpiryDays: 45 } as AppConfig;

    const service = new HoldsService(prisma as never, txHelper as never, ledgerService, appConfig, {
      getConfig: () => coinConfig,
    });
    return { prisma, ledgerService, service };
  }

  it('creates hold on activity.flagged and logs domain warning on invalid input', async () => {
    const { prisma, service } = setup();
    const now = new Date('2026-12-09T10:00:00Z');
    prisma.hold.create.mockResolvedValueOnce({
      id: 'h_1',
      owner_id: 'u_1',
      owner_type: 'user',
      activity_id: 'a_bad',
      activity_type: 'run',
      avg_pace_s_per_km: null,
      amount: 0,
      state: 'held',
      created_at: now,
      resolved_at: null,
      resolution: null,
    });

    const res = await service.handleActivityFlagged({
      activity_id: 'a_bad',
      owner_id: 'u_1',
      owner_type: 'user',
      type: 'run',
      distance_m: 0,
      duration_s: 100,
    });
    expect(res.decision).toMatchObject({ action: 'create_hold', amount: 0 });
  });

  it('handles activity.verified direct credit, treadmill baseline skip, and zero-coin noop', async () => {
    const { prisma, ledgerService, service } = setup();

    // Direct credit for walk -> updates pace baseline
    const resWalk = await service.handleActivityVerified({
      activity_id: 'a_walk',
      owner_id: 'u_1',
      owner_type: 'user',
      type: 'walk',
      distance_m: 2000,
      duration_s: 1200,
      avg_pace_s_per_km: 600,
    });
    expect(resWalk.decision).toMatchObject({ action: 'credit_direct', amount: 10 });
    expect(ledgerService.creditInTx).toHaveBeenCalledTimes(1);
    expect(prisma.paceBaseline.upsert).toHaveBeenCalledTimes(1);

    // Direct credit for treadmill -> skips pace baseline
    await service.handleActivityVerified({
      activity_id: 'a_tm',
      owner_id: 'u_1',
      owner_type: 'user',
      type: 'treadmill',
      distance_m: 5000,
      duration_s: 1500,
    });
    expect(prisma.paceBaseline.upsert).toHaveBeenCalledTimes(1);

    // Zero-coin activity.verified -> noop
    const resZero = await service.handleActivityVerified({
      activity_id: 'a_zero',
      owner_id: 'u_1',
      owner_type: 'user',
      type: 'run',
      distance_m: 50,
      duration_s: 20,
    });
    expect(resZero.decision).toMatchObject({ action: 'noop', reason: 'zero_coins' });
  });

  it('handles forfeitHoldsForSubject and adminResolveHold branches', async () => {
    const { prisma, ledgerService, service } = setup();
    const now = new Date('2026-12-09T10:00:00Z');
    const heldRow = {
      id: 'h_1',
      owner_id: 'u_1',
      owner_type: 'user',
      activity_id: 'a_1',
      activity_type: 'run',
      avg_pace_s_per_km: new Prisma.Decimal(300),
      amount: 40,
      state: 'held',
      created_at: new Date(now.getTime() - 50 * MS_PER_DAY),
      resolved_at: null,
      resolution: null,
    };

    // forfeitHoldsForSubject
    prisma.hold.findMany.mockResolvedValueOnce([{ activity_id: 'a_1' }]);
    prisma.hold.findUnique.mockResolvedValueOnce(heldRow);
    prisma.hold.update.mockResolvedValueOnce({ ...heldRow, state: 'forfeited' });
    expect(await service.forfeitHoldsForSubject('u_1')).toBe(1);

    // adminResolveHold notFound
    prisma.hold.findUnique.mockResolvedValueOnce(null);
    await expect(service.adminResolveHold('h_missing', 'release')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });

    // adminResolveHold release
    prisma.hold.findUnique.mockResolvedValueOnce(heldRow).mockResolvedValueOnce(heldRow);
    prisma.hold.update.mockResolvedValueOnce({
      ...heldRow,
      state: 'released',
      resolution: 'admin_released',
    });
    const rel = await service.adminResolveHold('h_1', 'release');
    expect(rel.decision).toMatchObject({ action: 'release_hold', resolution: 'admin_released' });
    expect(ledgerService.creditInTx).toHaveBeenCalledTimes(1);

    // adminResolveHold forfeit
    prisma.hold.findUnique.mockResolvedValueOnce(heldRow).mockResolvedValueOnce(heldRow);
    prisma.hold.update.mockResolvedValueOnce({
      ...heldRow,
      state: 'forfeited',
      resolution: 'admin_forfeited',
    });
    const forf = await service.adminResolveHold('h_1', 'forfeit');
    expect(forf.decision).toMatchObject({ action: 'forfeit_hold', resolution: 'admin_forfeited' });

    // adminResolveHold conflict on already forfeited
    prisma.hold.findUnique
      .mockResolvedValueOnce({ ...heldRow, state: 'forfeited' })
      .mockResolvedValueOnce({ ...heldRow, state: 'forfeited' });
    await expect(service.adminResolveHold('h_1', 'release')).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_FAILED,
    });
  });

  it('expires stale holds inside transaction', async () => {
    const { prisma, service } = setup();
    const now = new Date('2026-12-09T10:00:00Z');
    const staleHold = {
      id: 'h_stale',
      owner_id: 'u_1',
      owner_type: 'user',
      activity_id: 'a_stale',
      activity_type: 'run',
      avg_pace_s_per_km: null,
      amount: 30,
      state: 'held',
      created_at: new Date(now.getTime() - 46 * MS_PER_DAY),
      resolved_at: null,
      resolution: null,
    };

    prisma.hold.findMany.mockResolvedValueOnce([{ activity_id: 'a_stale' }]);
    prisma.hold.findUnique.mockResolvedValueOnce(staleHold);
    prisma.hold.update.mockResolvedValueOnce({ ...staleHold, state: 'forfeited' });

    expect(await service.expireStaleHolds(now)).toBe(1);
  });
});
