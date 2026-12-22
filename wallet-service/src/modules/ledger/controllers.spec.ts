import { ErrorCode } from '../../common/errors/error-codes';
import { AppException } from '../../common/errors/app.exception';
import { AppConfig } from '../../common/config/app.config';
import { CoinConfig } from '../../common/config/wallet-config.types';
import { AdminWalletController } from './admin-wallet.controller';
import { encodeLedgerCursor } from './cursor';
import { InternalWalletController } from './internal-wallet.controller';
import { LedgerService } from './ledger.service';
import { WalletQueryService } from './wallet-query.service';
import { WalletController } from './wallet.controller';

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

describe('Wallet, Internal, and Admin Controllers & WalletQueryService', () => {
  const appConfig = {
    internalApiToken: 'secret-token-for-tests-1234',
    adjustSupportMax: 500,
  } as AppConfig;

  it('WalletController scopes queries to authenticated subject and omits meta', async () => {
    const now = new Date('2026-12-09T10:00:00Z');
    const prisma = {
      balance: { findUnique: jest.fn().mockResolvedValue({ balance: 120 }) },
      hold: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 40 } }) },
      ledger: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'l_2', delta: 40, reason: 'run_verified', ref_id: 'a_2', created_at: now },
          { id: 'l_1', delta: -10, reason: 'level_skip', ref_id: 'sk_1', created_at: now },
        ]),
      },
    };
    const queryService = new WalletQueryService(prisma as never, appConfig, {
      getConfig: () => coinConfig,
    });
    const controller = new WalletController(queryService);

    const summary = await controller.getWallet({ sub: 'u_1', sub_type: 'user', premium: false });
    expect(summary).toEqual({
      balance: 120,
      available: 120,
      held: 40,
      held_explanation:
        'Coins from flagged runs stay on hold until verification or appeal review completes.',
      currency: 'coins',
      recent: [
        {
          id: 'l_2',
          delta: 40,
          reason: 'run_verified',
          ref_id: 'a_2',
          at: now.toISOString(),
          type: 'run_reward',
          status: 'completed',
          title: 'Run reward',
          badge_label: 'Run reward',
          ref: { type: 'activity', id: 'a_2' },
        },
        {
          id: 'l_1',
          delta: -10,
          reason: 'level_skip',
          ref_id: 'sk_1',
          at: now.toISOString(),
          type: 'skip_cost',
          status: 'completed',
          title: 'Skip level 1',
          badge_label: 'Skip cost',
          ref: { type: 'level', id: 'sk_1' },
        },
      ],
    });
    expect('meta' in summary.recent[0]).toBe(false);

    // Unknown legacy reasons map cleanly to type 'other'
    prisma.ledger.findMany.mockResolvedValueOnce([
      { id: 'l_unk', delta: 5, reason: 'legacy_bonus_xyz', ref_id: null, created_at: now },
    ]);
    const legacyPage = await controller.getLedger(
      { sub: 'u_1', sub_type: 'user', premium: false },
      { limit: 1 },
    );
    expect(legacyPage.items[0]).toMatchObject({
      type: 'other',
      status: 'completed',
      title: 'Wallet transaction',
      badge_label: 'Other',
      ref: null,
    });

    prisma.ledger.findMany.mockResolvedValueOnce([
      { id: 'l_2', delta: 40, reason: 'run_verified', ref_id: 'a_2', created_at: now },
      { id: 'l_1', delta: -10, reason: 'level_skip', ref_id: 'sk_1', created_at: now },
    ]);

    const page1 = await controller.getLedger(
      { sub: 'u_1', sub_type: 'user', premium: false },
      { limit: 1 },
    );
    expect(page1.items).toHaveLength(1);
    expect(typeof page1.next_cursor).toBe('string');

    prisma.ledger.findMany.mockResolvedValueOnce([
      { id: 'l_1', delta: -10, reason: 'level_skip', ref_id: 'sk_1', created_at: now },
    ]);
    const page2 = await controller.getLedger(
      { sub: 'u_1', sub_type: 'user', premium: false },
      { limit: 1, cursor: page1.next_cursor! },
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.next_cursor).toBeNull();

    const fakeCursor = encodeLedgerCursor({ created_at: now, id: 'l_1' }, 'wrong-secret');
    await expect(
      controller.getLedger(
        { sub: 'u_1', sub_type: 'user', premium: false },
        { cursor: fakeCursor },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });
  });

  it('InternalWalletController refuses guest debit, validates idempotency key, and runs dry-run estimate', async () => {
    const ledgerService = {
      debit: jest.fn(),
      refund: jest.fn(),
    } as unknown as LedgerService;
    const prisma = {
      walletAlias: { findUnique: jest.fn().mockResolvedValue(null) },
      paceBaseline: {
        findUnique: jest.fn().mockResolvedValue({ runs_count: 5, avg_pace_s_per_km: '300.00' }),
      },
      ownerTier: { findUnique: jest.fn().mockResolvedValue({ tier: 'expert' }) },
    };
    const queryService = new WalletQueryService(prisma as never, appConfig, {
      getConfig: () => coinConfig,
    });
    const controller = new InternalWalletController(ledgerService, queryService);

    await expect(
      controller.debit(
        {
          owner_id: 'g_1',
          owner_type: 'guest',
          amount: 10,
          reason: 'level_skip',
        },
        'k1',
      ),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });

    await expect(
      controller.debit({
        owner_id: 'u_1',
        owner_type: 'user',
        amount: 10,
        reason: 'level_skip',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_REQUIRED });

    await expect(
      controller.debit(
        {
          owner_id: 'u_1',
          owner_type: 'user',
          amount: 10,
          reason: 'level_skip',
          idempotency_key: 'k2',
        },
        'k1',
      ),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });

    const est = await controller.estimate({
      owner_id: 'u_1',
      type: 'run',
      distance_m: 5000,
      duration_s: 1500,
      avg_pace_s_per_km: 300,
    });
    expect(est.coins).toBe(48);
    expect(est.warnings).toEqual([]);

    const badEst = await controller.estimate({
      owner_id: 'u_1',
      type: 'run',
      distance_m: 0,
      duration_s: 1500,
    });
    expect(badEst.coins).toBe(0);
    expect(badEst.warnings).toEqual(['invalid_input']);
  });

  it('AdminWalletController enforces note length, support max limit, and super_admin privileges', async () => {
    const ledgerService = {
      credit: jest.fn().mockResolvedValue({
        ledger: {
          id: 'l_adj',
          owner_id: 'u_1',
          delta: 600,
          reason: 'adjustment',
          created_at: new Date('2026-12-09T10:00:00Z'),
        },
        balance: 600,
        replayed: false,
      }),
      debit: jest.fn(),
    } as unknown as LedgerService;
    const queryService = {
      getDetailedWallet: jest.fn(),
      listReconciliationRuns: jest.fn().mockResolvedValue([]),
    } as unknown as WalletQueryService;
    const controller = new AdminWalletController(appConfig, ledgerService, queryService);

    await expect(
      controller.adjustWallet('u_1', { delta: 0, note: 'valid note' }, {
        adminActor: { admin_id: 'adm_1', role: 'support' },
      } as never),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });

    await expect(
      controller.adjustWallet('u_1', { delta: 10, note: '   ' }, {
        adminActor: { admin_id: 'adm_1', role: 'support' },
      } as never),
    ).rejects.toMatchObject({ code: ErrorCode.NOTE_REQUIRED });

    await expect(
      controller.adjustWallet('u_1', { delta: 10, note: 'abc' }, {
        adminActor: { admin_id: 'adm_1', role: 'support' },
      } as never),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });

    await expect(
      controller.adjustWallet('u_1', { delta: 501, note: 'Large compensation grant' }, {
        adminActor: { admin_id: 'adm_1', role: 'support' },
      } as never),
    ).rejects.toThrow(AppException);

    const res = await controller.adjustWallet(
      'u_1',
      { delta: 600, note: 'Super admin compensation grant' },
      { adminActor: { admin_id: 'adm_2', role: 'super_admin' } } as never,
      'idem-adm-1',
    );
    expect(res.delta).toBe(600);
    expect(await controller.getReconciliationRuns()).toEqual({ runs: [] });
  });
});
