if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import * as fc from 'fast-check';
import { AppConfig, validateEnv } from '../src/common/config/app.config';
import {
  COIN_CONFIG_PROVIDER,
  FileCoinConfigProvider,
  FileShopConfigProvider,
  SHOP_CONFIG_PROVIDER,
} from '../src/common/config/wallet-config.provider';
import { AppException } from '../src/common/errors/app.exception';
import { ErrorCode } from '../src/common/errors/error-codes';
import { HoldsModule } from '../src/modules/holds/holds.module';
import { HoldsService } from '../src/modules/holds/holds.service';
import { LedgerModule } from '../src/modules/ledger/ledger.module';
import { LedgerService } from '../src/modules/ledger/ledger.service';
import { ShopModule } from '../src/modules/shop/shop.module';
import { ShopService } from '../src/modules/shop/shop.service';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { MS_PER_DAY } from '../src/domain';

jest.setTimeout(120_000);

describe('Wallet Persistence Integration (PostgreSQL)', () => {
  let container: StartedPostgreSqlContainer;
  let prisma: PrismaService;
  let ledgerService: LedgerService;
  let holdsService: HoldsService;
  let shopService: ShopService;

  const originalEnv = { ...process.env };

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const baseUri = container.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '25';
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = 'http://localhost:3001/.well-known/jwks.json';
    process.env.INTERNAL_API_TOKEN = 'integration-test-internal-token-12345';
    process.env.COIN_CONFIG_PATH = path.resolve(serviceRoot, 'config/coin-config.json');
    process.env.SHOP_CONFIG_PATH = path.resolve(serviceRoot, 'config/shop-config.json');

    @Global()
    @Module({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validate: validateEnv,
        }),
      ],
      providers: [
        AppConfig,
        FileCoinConfigProvider,
        { provide: COIN_CONFIG_PROVIDER, useExisting: FileCoinConfigProvider },
        FileShopConfigProvider,
        { provide: SHOP_CONFIG_PROVIDER, useExisting: FileShopConfigProvider },
      ],
      exports: [AppConfig, COIN_CONFIG_PROVIDER, SHOP_CONFIG_PROVIDER],
    })
    class TestConfigModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [TestConfigModule, PrismaModule, LedgerModule, HoldsModule, ShopModule],
    }).compile();

    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    ledgerService = moduleRef.get(LedgerService);
    holdsService = moduleRef.get(HoldsService);
    shopService = moduleRef.get(ShopService);
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
    if (container) {
      await container.stop();
    }
    process.env = originalEnv;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "consumable_usages", "user_equipped", "shop_item_audit_logs", "ledger_status_history", "purchases", "ledger", "balances", "holds", "pace_baselines", "owner_tiers", "outbox", "processed_events", "wallet_aliases", "reconciliation_runs" RESTART IDENTITY CASCADE`,
    );
  });

  async function assertAllBalancesMatchLedger(): Promise<void> {
    const balances = await prisma.balance.findMany();
    const sums = await prisma.$queryRaw<Array<{ owner_id: string; total: number }>>`
      SELECT l."owner_id", COALESCE(SUM(l."delta"), 0)::int AS "total"
      FROM "ledger" l
      LEFT JOIN LATERAL (
        SELECT h."status"
        FROM "ledger_status_history" h
        WHERE h."ledger_id" = l."id"
        ORDER BY h."created_at" DESC, h."id" DESC
        LIMIT 1
      ) ls ON TRUE
      WHERE COALESCE(ls."status", 'completed') IN ('completed', 'released')
      GROUP BY l."owner_id"
    `;
    const sumMap = new Map(sums.map((s) => [s.owner_id, s.total]));

    for (const row of balances) {
      expect(row.balance).toBeGreaterThanOrEqual(0);
      expect(row.balance).toBe(sumMap.get(row.owner_id) ?? 0);
    }
    for (const [ownerId, total] of sumMap.entries()) {
      const balRow = balances.find((b) => b.owner_id === ownerId);
      expect(balRow?.balance ?? 0).toBe(total);
      expect(total).toBeGreaterThanOrEqual(0);
    }
  }

  it('(a) enforces append-only trigger on ledger unless wallet.allow_purge = on inside tx', async () => {
    const created = await ledgerService.credit({
      owner_id: 'u_purge_1',
      owner_type: 'user',
      amount: 100,
      reason: 'level_clear',
      ref_id: 'lvl_1',
      idempotency_key: 'purge-test-1',
    });

    await expect(
      prisma.$executeRaw`UPDATE "ledger" SET "delta" = 500 WHERE "id" = ${created.ledger.id}`,
    ).rejects.toThrow(/append-only/i);

    await expect(
      prisma.$executeRaw`DELETE FROM "ledger" WHERE "id" = ${created.ledger.id}`,
    ).rejects.toThrow(/append-only/i);

    // Succeeds only inside a transaction with SET LOCAL wallet.allow_purge = 'on'
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL wallet.allow_purge = 'on'`);
      const updatedCount = await tx.$executeRaw`
        UPDATE "ledger" SET "ref_id" = 'lvl_1_purged' WHERE "id" = ${created.ledger.id}
      `;
      expect(updatedCount).toBe(1);
      const deletedCount = await tx.$executeRaw`
        DELETE FROM "ledger" WHERE "id" = ${created.ledger.id}
      `;
      expect(deletedCount).toBe(1);
    });

    const remaining = await prisma.ledger.findUnique({ where: { id: created.ledger.id } });
    expect(remaining).toBeNull();
  });

  it('(b) handles 100 concurrent debits of 10 against balance 500 with exactly 50 successes and final balance 0', async () => {
    await ledgerService.credit({
      owner_id: 'u_conc',
      owner_type: 'user',
      amount: 500,
      reason: 'adjustment',
      idempotency_key: 'seed-500',
    });

    const results = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) =>
        ledgerService.debit({
          owner_id: 'u_conc',
          owner_type: 'user',
          amount: 10,
          reason: 'level_skip',
          ref_id: `skip_${i}`,
          idempotency_key: `conc-debit-${i}`,
        }),
      ),
    );

    const successes = results.filter((r) => r.status === 'fulfilled');
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(successes).toHaveLength(50);
    expect(failures).toHaveLength(50);
    for (const fail of failures) {
      expect(fail.reason).toBeInstanceOf(AppException);
      expect((fail.reason as AppException).code).toBe(ErrorCode.INSUFFICIENT_COINS);
    }

    expect(await ledgerService.getBalance('u_conc')).toBe(0);
    await assertAllBalancesMatchLedger();
  });

  it('(c) enforces idempotency replay and conflict for credit and debit', async () => {
    // Credit replay & conflict
    const c1 = await ledgerService.credit({
      owner_id: 'u_idem',
      owner_type: 'user',
      amount: 100,
      reason: 'level_clear',
      ref_id: 'lvl_2',
      idempotency_key: 'idem-c1',
    });
    expect(c1.replayed).toBe(false);
    expect(c1.balance).toBe(100);

    const c1Replay = await ledgerService.credit({
      owner_id: 'u_idem',
      owner_type: 'user',
      amount: 100,
      reason: 'level_clear',
      ref_id: 'lvl_2',
      idempotency_key: 'idem-c1',
    });
    expect(c1Replay.replayed).toBe(true);
    expect(c1Replay.ledger.id).toBe(c1.ledger.id);

    await expect(
      ledgerService.credit({
        owner_id: 'u_idem',
        owner_type: 'user',
        amount: 200,
        reason: 'level_clear',
        ref_id: 'lvl_2',
        idempotency_key: 'idem-c1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });

    // Debit replay & conflict (including concurrent identical debit at exact remaining balance)
    const d1 = await ledgerService.debit({
      owner_id: 'u_idem',
      owner_type: 'user',
      amount: 40,
      reason: 'level_skip',
      ref_id: 'skip_a',
      idempotency_key: 'idem-d1',
    });
    expect(d1.replayed).toBe(false);
    expect(d1.balance).toBe(60);

    const d1Replay = await ledgerService.debit({
      owner_id: 'u_idem',
      owner_type: 'user',
      amount: 40,
      reason: 'level_skip',
      ref_id: 'skip_a',
      idempotency_key: 'idem-d1',
    });
    expect(d1Replay.replayed).toBe(true);
    expect(d1Replay.ledger.id).toBe(d1.ledger.id);

    await expect(
      ledgerService.debit({
        owner_id: 'u_idem',
        owner_type: 'user',
        amount: 50,
        reason: 'level_skip',
        ref_id: 'skip_a',
        idempotency_key: 'idem-d1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });

    // Two concurrent identical debits of full remaining balance (60) -> both resolve to same ledger id
    const [raceA, raceB] = await Promise.all([
      ledgerService.debit({
        owner_id: 'u_idem',
        owner_type: 'user',
        amount: 60,
        reason: 'level_skip',
        ref_id: 'skip_race',
        idempotency_key: 'idem-d-race',
      }),
      ledgerService.debit({
        owner_id: 'u_idem',
        owner_type: 'user',
        amount: 60,
        reason: 'level_skip',
        ref_id: 'skip_race',
        idempotency_key: 'idem-d-race',
      }),
    ]);
    expect(raceA.ledger.id).toBe(raceB.ledger.id);
    expect(await ledgerService.getBalance('u_idem')).toBe(0);
    await assertAllBalancesMatchLedger();
  });

  it('(d) allows refund once only (idempotent replay allowed, second key rejected)', async () => {
    await ledgerService.credit({
      owner_id: 'u_ref',
      owner_type: 'user',
      amount: 100,
      reason: 'adjustment',
      idempotency_key: 'seed-ref',
    });
    await ledgerService.debit({
      owner_id: 'u_ref',
      owner_type: 'user',
      amount: 45,
      reason: 'level_skip',
      ref_id: 'skip_ref_1',
      idempotency_key: 'deb-ref-1',
    });

    const r1 = await ledgerService.refund({
      owner_id: 'u_ref',
      owner_type: 'user',
      ref_id: 'skip_ref_1',
      idempotency_key: 'refund-k1',
    });
    expect(r1.replayed).toBe(false);
    expect(r1.balance).toBe(100);

    // Same idempotency_key replays
    const r1Replay = await ledgerService.refund({
      owner_id: 'u_ref',
      owner_type: 'user',
      ref_id: 'skip_ref_1',
      idempotency_key: 'refund-k1',
    });
    expect(r1Replay.replayed).toBe(true);
    expect(r1Replay.ledger.id).toBe(r1.ledger.id);

    // Different idempotency_key for already-refunded ref_id is rejected
    await expect(
      ledgerService.refund({
        owner_id: 'u_ref',
        owner_type: 'user',
        ref_id: 'skip_ref_1',
        idempotency_key: 'refund-k2',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.REFUND_NOT_ALLOWED });

    // Concurrent two different keys racing to refund the same debit -> exactly 1 succeeds
    await ledgerService.debit({
      owner_id: 'u_ref',
      owner_type: 'user',
      amount: 25,
      reason: 'level_skip',
      ref_id: 'skip_ref_2',
      idempotency_key: 'deb-ref-2',
    });
    const concurrentRefunds = await Promise.allSettled([
      ledgerService.refund({
        owner_id: 'u_ref',
        owner_type: 'user',
        ref_id: 'skip_ref_2',
        idempotency_key: 'refund-race-1',
      }),
      ledgerService.refund({
        owner_id: 'u_ref',
        owner_type: 'user',
        ref_id: 'skip_ref_2',
        idempotency_key: 'refund-race-2',
      }),
    ]);
    expect(concurrentRefunds.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = concurrentRefunds.find(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect((rejected?.reason as AppException).code).toBe(ErrorCode.REFUND_NOT_ALLOWED);

    await assertAllBalancesMatchLedger();
  });

  it('persists holds (including 0-amount holds, fixed release, expiry, baseline) and shop purchases', async () => {
    // 0-amount hold created & released without ledger row
    const zeroFlag = await holdsService.handleActivityFlagged({
      activity_id: 'a_zero',
      owner_id: 'u_hold',
      owner_type: 'user',
      type: 'treadmill',
      distance_m: 100,
      duration_s: 30,
      avg_pace_s_per_km: 300,
    });
    expect(zeroFlag.decision.action).toBe('create_hold');
    expect(zeroFlag.hold?.amount).toBe(0);

    const zeroRelease = await holdsService.handleAppealResolved({
      activity_id: 'a_zero',
      appeal_id: 'ap_zero',
      user_id: 'u_hold',
      outcome: 'overturned',
    });
    expect(zeroRelease.decision.action).toBe('release_hold');
    expect(zeroRelease.ledgerResult).toBeUndefined();
    expect(await ledgerService.getBalance('u_hold')).toBe(0);

    // Non-zero hold created (5km run = 40), released via appeal_overturned -> updates balance & baseline
    const runFlag = await holdsService.handleActivityFlagged({
      activity_id: 'a_run_1',
      owner_id: 'u_hold',
      owner_type: 'user',
      type: 'run',
      distance_m: 5000,
      duration_s: 1500,
      avg_pace_s_per_km: 300,
    });
    expect(runFlag.hold?.amount).toBe(40);
    expect(
      await prisma.paceBaseline.findUnique({
        where: { owner_id_type: { owner_id: 'u_hold', type: 'run' } },
      }),
    ).toBeNull();

    const runRelease = await holdsService.handleAppealResolved({
      activity_id: 'a_run_1',
      appeal_id: 'ap_1',
      user_id: 'u_hold',
      outcome: 'overturned',
    });
    expect(runRelease.ledgerResult?.balance).toBe(40);
    const baseline = await prisma.paceBaseline.findUnique({
      where: { owner_id_type: { owner_id: 'u_hold', type: 'run' } },
    });
    expect(baseline?.runs_count).toBe(1);

    // Stale hold expiry
    await holdsService.handleActivityFlagged({
      activity_id: 'a_stale',
      owner_id: 'u_hold',
      owner_type: 'user',
      type: 'walk',
      distance_m: 2000,
      duration_s: 1200,
      avg_pace_s_per_km: 600,
    });
    await prisma.hold.update({
      where: { activity_id: 'a_stale' },
      data: { created_at: new Date(Date.now() - 46 * MS_PER_DAY) },
    });
    expect(await holdsService.expireStaleHolds(new Date())).toBe(1);
    const staleRow = await prisma.hold.findUnique({ where: { activity_id: 'a_stale' } });
    expect(staleRow?.state).toBe('forfeited');
    expect(staleRow?.resolution).toBe('expired');

    // Shop purchase: cosmetic once-only + streak_freeze repeatable
    await ledgerService.credit({
      owner_id: 'u_hold',
      owner_type: 'user',
      amount: 300,
      reason: 'adjustment',
      idempotency_key: 'topup-shop',
    });

    const p1 = await shopService.purchase({
      owner_id: 'u_hold',
      owner_type: 'user',
      item_id: 'route_amber',
      idempotency_key: 'shop-1',
    });
    expect(p1.balance).toBe(280);

    await expect(
      shopService.purchase({
        owner_id: 'u_hold',
        owner_type: 'user',
        item_id: 'route_amber',
        idempotency_key: 'shop-2',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ALREADY_OWNED });

    await shopService.purchase({
      owner_id: 'u_hold',
      owner_type: 'user',
      item_id: 'streak_freeze',
      idempotency_key: 'shop-3',
    });
    const p4 = await shopService.purchase({
      owner_id: 'u_hold',
      owner_type: 'user',
      item_id: 'streak_freeze',
      idempotency_key: 'shop-4',
    });
    expect(p4.balance).toBe(80);
    await assertAllBalancesMatchLedger();
  });

  it('(f) held coins appear in ledger, are non-spendable, and transition cleanly to released or reversed', async () => {
    await holdsService.handleActivityFlagged({
      activity_id: 'act_flag_spend',
      owner_id: 'u_hold_vis',
      owner_type: 'user',
      type: 'run',
      distance_m: 10000,
      duration_s: 3000,
      avg_pace_s_per_km: 300,
    });
    expect(await ledgerService.getBalance('u_hold_vis')).toBe(0);

    // Held coins cannot be spent on shop items
    await expect(
      shopService.purchase({
        owner_id: 'u_hold_vis',
        owner_type: 'user',
        item_id: 'route_amber',
        idempotency_key: 'buy-with-held',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.INSUFFICIENT_COINS });

    // Forfeited hold stays visible as 'reversed' and keeps balance 0 (safe to re-run)
    await holdsService.handleAppealResolved({
      activity_id: 'act_flag_spend',
      appeal_id: 'ap_forfeit',
      user_id: 'u_hold_vis',
      outcome: 'upheld',
    });
    await holdsService.handleAppealResolved({
      activity_id: 'act_flag_spend',
      appeal_id: 'ap_forfeit_replay',
      user_id: 'u_hold_vis',
      outcome: 'upheld',
    });
    const forfeitedHold = await prisma.hold.findUniqueOrThrow({
      where: { activity_id: 'act_flag_spend' },
    });
    expect(forfeitedHold.ledger_id).toBeTruthy();
    const statuses = await prisma.ledgerStatusHistory.findMany({
      where: { ledger_id: forfeitedHold.ledger_id! },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });
    expect(statuses.map((s) => s.status)).toEqual(['held', 'reversed']);
    expect(await ledgerService.getBalance('u_hold_vis')).toBe(0);
    await assertAllBalancesMatchLedger();
  });

  it('(e) randomized property test: after every credit, debit, refund, hold release and purchase, balance === SUM(ledger.delta) and >= 0', async () => {
    type RandomStep =
      | { kind: 'credit'; ownerIdx: number; amount: number }
      | { kind: 'debit'; ownerIdx: number; amount: number }
      | { kind: 'refund'; ownerIdx: number }
      | { kind: 'hold_release'; ownerIdx: number; distanceM: number }
      | { kind: 'purchase'; ownerIdx: number; itemId: 'route_amber' | 'streak_freeze' };

    const owners = ['u_prop_1', 'u_prop_2'];

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant('credit' as const),
              ownerIdx: fc.integer({ min: 0, max: 1 }),
              amount: fc.integer({ min: 1, max: 200 }),
            }),
            fc.record({
              kind: fc.constant('debit' as const),
              ownerIdx: fc.integer({ min: 0, max: 1 }),
              amount: fc.integer({ min: 1, max: 200 }),
            }),
            fc.record({
              kind: fc.constant('refund' as const),
              ownerIdx: fc.integer({ min: 0, max: 1 }),
            }),
            fc.record({
              kind: fc.constant('hold_release' as const),
              ownerIdx: fc.integer({ min: 0, max: 1 }),
              distanceM: fc.constantFrom(50, 100, 3000, 5000),
            }),
            fc.record({
              kind: fc.constant('purchase' as const),
              ownerIdx: fc.integer({ min: 0, max: 1 }),
              itemId: fc.constantFrom<'route_amber' | 'streak_freeze'>(
                'route_amber',
                'streak_freeze',
              ),
            }),
          ),
          { minLength: 1, maxLength: 18 },
        ),
        async (steps: RandomStep[]) => {
          await prisma.$executeRawUnsafe(
            `TRUNCATE TABLE "purchases", "ledger", "balances", "holds", "pace_baselines", "owner_tiers", "outbox" RESTART IDENTITY CASCADE`,
          );

          const debitRefs: Record<string, string[]> = { u_prop_1: [], u_prop_2: [] };
          let seq = 0;

          for (const step of steps) {
            seq += 1;
            const ownerId = owners[step.ownerIdx];

            if (step.kind === 'credit') {
              await ledgerService.credit({
                owner_id: ownerId,
                owner_type: 'user',
                amount: step.amount,
                reason: 'level_clear',
                ref_id: `lvl_${seq}`,
                idempotency_key: `prop-c-${seq}`,
              });
            } else if (step.kind === 'debit') {
              const refId = `prop_deb_${seq}`;
              try {
                await ledgerService.debit({
                  owner_id: ownerId,
                  owner_type: 'user',
                  amount: step.amount,
                  reason: 'level_skip',
                  ref_id: refId,
                  idempotency_key: `prop-d-${seq}`,
                });
                debitRefs[ownerId].push(refId);
              } catch (err) {
                expect((err as AppException).code).toBe(ErrorCode.INSUFFICIENT_COINS);
              }
            } else if (step.kind === 'refund') {
              const refId = debitRefs[ownerId][0] ?? `missing_${seq}`;
              try {
                await ledgerService.refund({
                  owner_id: ownerId,
                  owner_type: 'user',
                  ref_id: refId,
                  idempotency_key: `prop-r-${seq}`,
                });
              } catch (err) {
                expect((err as AppException).code).toBe(ErrorCode.REFUND_NOT_ALLOWED);
              }
            } else if (step.kind === 'hold_release') {
              const activityId = `prop_act_${seq}`;
              await holdsService.handleActivityFlagged({
                activity_id: activityId,
                owner_id: ownerId,
                owner_type: 'user',
                type: 'run',
                distance_m: step.distanceM,
                duration_s: Math.max(30, Math.round(step.distanceM * 0.3)),
                avg_pace_s_per_km: 300,
              });
              await holdsService.handleAppealResolved({
                activity_id: activityId,
                appeal_id: `prop_ap_${seq}`,
                user_id: ownerId,
                outcome: 'overturned',
              });
            } else if (step.kind === 'purchase') {
              try {
                await shopService.purchase({
                  owner_id: ownerId,
                  owner_type: 'user',
                  item_id: step.itemId,
                  idempotency_key: `prop-p-${seq}`,
                });
              } catch (err) {
                expect([ErrorCode.INSUFFICIENT_COINS, ErrorCode.ALREADY_OWNED]).toContain(
                  (err as AppException).code,
                );
              }
            }

            await assertAllBalancesMatchLedger();
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  it('(g) 0003 and 0004 migrations up, down, and re-up preserve schema integrity and seed shop_items', async () => {
    const baseUri = container.getConnectionUri();
    const migUrl = baseUri.replace(/\/[^/?]+(\?|$)/, '/wallet_mig_verify$1');
    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    const schemaPath = path.join(serviceRoot, 'prisma/schema.prisma');
    const down0003Path = path.join(
      serviceRoot,
      'prisma/migrations/0003_shop_catalogue_ledger_status_and_equip/down.sql',
    );
    const down0004Path = path.join(
      serviceRoot,
      'prisma/migrations/0004_consumable_usage_revert/down.sql',
    );

    await prisma.$executeRawUnsafe('DROP DATABASE IF EXISTS "wallet_mig_verify"');
    await prisma.$executeRawUnsafe('CREATE DATABASE "wallet_mig_verify"');

    const { PrismaClient } = await import('@prisma/client');
    try {
      // 1. Migrate up (0001 -> 0002 -> 0003 -> 0004)
      execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
        cwd: serviceRoot,
        env: { ...process.env, DATABASE_URL: migUrl },
        stdio: 'pipe',
      });

      const migPrisma = new PrismaClient({ datasources: { db: { url: migUrl } } });
      await migPrisma.$connect();
      try {
        const seeded = await migPrisma.shopItem.findMany({
          orderBy: { sort_order: 'asc' },
          select: { id: true },
        });
        expect(seeded.map((r) => r.id)).toEqual(['theme_dusk', 'route_amber', 'streak_freeze']);

        // 2. Execute 0004 down.sql then 0003 down.sql and remove both from _prisma_migrations
        execFileSync(
          process.execPath,
          [prismaCli, 'db', 'execute', '--file', down0004Path, '--schema', schemaPath],
          {
            cwd: serviceRoot,
            env: { ...process.env, DATABASE_URL: migUrl },
            stdio: 'pipe',
          },
        );
        const colBefore0003Down = await migPrisma.$queryRawUnsafe<Array<{ column_name: string }>>(
          `SELECT column_name FROM information_schema.columns WHERE table_name = 'consumable_usages' AND column_name = 'reverted_at'`,
        );
        expect(colBefore0003Down).toEqual([]);

        execFileSync(
          process.execPath,
          [prismaCli, 'db', 'execute', '--file', down0003Path, '--schema', schemaPath],
          {
            cwd: serviceRoot,
            env: { ...process.env, DATABASE_URL: migUrl },
            stdio: 'pipe',
          },
        );
        await migPrisma.$executeRawUnsafe(
          `DELETE FROM "_prisma_migrations" WHERE "migration_name" IN ('0003_shop_catalogue_ledger_status_and_equip', '0004_consumable_usage_revert')`,
        );

        const shopTableCheck = await migPrisma.$queryRawUnsafe<Array<{ regclass: string | null }>>(
          `SELECT to_regclass('public.shop_items')::text AS regclass`,
        );
        expect(shopTableCheck[0].regclass).toBeNull();
      } finally {
        await migPrisma.$disconnect();
      }

      // 3. Re-up 0003 and 0004 cleanly
      execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
        cwd: serviceRoot,
        env: { ...process.env, DATABASE_URL: migUrl },
        stdio: 'pipe',
      });

      const reupPrisma = new PrismaClient({ datasources: { db: { url: migUrl } } });
      await reupPrisma.$connect();
      try {
        const reseeded = await reupPrisma.shopItem.findMany({
          orderBy: { sort_order: 'asc' },
          select: { id: true },
        });
        expect(reseeded.map((r) => r.id)).toEqual(['theme_dusk', 'route_amber', 'streak_freeze']);
        const colAfterReup = await reupPrisma.$queryRawUnsafe<Array<{ column_name: string }>>(
          `SELECT column_name FROM information_schema.columns WHERE table_name = 'consumable_usages' AND column_name = 'reverted_at'`,
        );
        expect(colAfterReup.map((r) => r.column_name)).toEqual(['reverted_at']);
      } finally {
        await reupPrisma.$disconnect();
      }
    } finally {
      await prisma.$executeRawUnsafe('DROP DATABASE IF EXISTS "wallet_mig_verify"');
    }
  });
});
