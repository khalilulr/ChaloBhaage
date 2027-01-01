if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { AppConfig, validateEnv } from '../src/common/config/app.config';
import { AppException } from '../src/common/errors/app.exception';
import { ErrorCode } from '../src/common/errors/error-codes';
import { MS_PER_DAY, SubscriptionStatus } from '../src/domain';
import { ContractValidatorService } from '../src/modules/events/contract-validator.service';
import { EventsModule } from '../src/modules/events/events.module';
import { MetricsModule } from '../src/common/metrics/metrics.module';
import { SubscriptionPersistenceService } from '../src/modules/subscriptions/subscription-persistence.service';
import { SubscriptionsModule } from '../src/modules/subscriptions/subscriptions.module';
import { VerifiersModule } from '../src/modules/verifiers/verifiers.module';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { TransactionHelper } from '../src/prisma/transaction.helper';

jest.setTimeout(120_000);

describe('Subscription Persistence Integration (PostgreSQL + FakeVerifier)', () => {
  let container: StartedPostgreSqlContainer;
  let prisma: PrismaService;
  let txHelper: TransactionHelper;
  let service: SubscriptionPersistenceService;
  let contractValidator: ContractValidatorService;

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
    process.env.DB_POOL_MAX = '20';
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = 'http://localhost:3001/.well-known/jwks.json';
    process.env.INTERNAL_API_TOKEN = 'integration-test-internal-token-12345';
    process.env.STORE_MODE = 'fake';
    process.env.DISABLE_RABBITMQ = 'true';

    @Global()
    @Module({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validate: validateEnv,
        }),
      ],
      providers: [AppConfig],
      exports: [AppConfig],
    })
    class TestConfigModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [
        TestConfigModule,
        MetricsModule,
        PrismaModule,
        VerifiersModule,
        SubscriptionsModule,
        EventsModule,
      ],
    }).compile();

    prisma = moduleRef.get(PrismaService);
    txHelper = moduleRef.get(TransactionHelper);
    service = moduleRef.get(SubscriptionPersistenceService);
    contractValidator = moduleRef.get(ContractValidatorService);
    await prisma.$connect();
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
      'TRUNCATE TABLE "receipts", "subscriptions", "user_premium", "idempotency_keys", "outbox", "processed_events" CASCADE',
    );
  });

  it('persists subscription, receipt, user_premium, and emits premium.changed only on transition', async () => {
    const now = new Date('2026-12-09T12:00:00.000Z');

    // 1. First active subscription -> premium false -> true (emits 1 outbox event)
    const first = await service.verifyPurchase({
      userId: 'u_1',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:active:30',
      idempotencyKey: 'idem_1',
      traceId: 'tr_1',
      now,
    });

    expect(first.premium).toBe(true);
    expect(first.premium_until).toBe(new Date(now.getTime() + 30 * MS_PER_DAY).toISOString());
    expect(first.replayed).toBe(false);

    const outboxAfterFirst = await prisma.outbox.findMany({ orderBy: { created_at: 'asc' } });
    expect(outboxAfterFirst).toHaveLength(1);
    expect(outboxAfterFirst[0].topic).toBe('premium.changed');
    expect(contractValidator.validate('premium.changed', outboxAfterFirst[0].payload)).toEqual({
      valid: true,
    });

    // 2. Same Idempotency-Key + same payload -> replays without creating receipt or outbox
    const replay = await service.verifyPurchase({
      userId: 'u_1',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:active:30',
      idempotencyKey: 'idem_1',
      now,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.subscription.id).toBe(first.subscription.id);
    expect(await prisma.receipt.count({ where: { user_id: 'u_1' } })).toBe(1);
    expect(await prisma.outbox.count()).toBe(1);

    // 3. Same Idempotency-Key + different payload -> IDEMPOTENCY_CONFLICT (409)
    await expect(
      service.verifyPurchase({
        userId: 'u_1',
        subType: 'user',
        store: 'google',
        productId: 'pro_yearly',
        purchaseToken: 'fake:active:30',
        idempotencyKey: 'idem_1',
        now,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });

    // 4. Second active subscription while already premium -> updates premium_until, emits NO new event
    const second = await service.verifyPurchase({
      userId: 'u_1',
      subType: 'user',
      store: 'google',
      productId: 'pro_yearly',
      purchaseToken: 'fake:grace:60',
      idempotencyKey: 'idem_2',
      now,
    });
    expect(second.premium).toBe(true);
    expect(second.premium_until).toBe(new Date(now.getTime() + 60 * MS_PER_DAY).toISOString());
    expect(await prisma.outbox.count()).toBe(1);

    const userPremium = await prisma.userPremium.findUniqueOrThrow({ where: { user_id: 'u_1' } });
    expect(userPremium.premium).toBe(true);
    expect(userPremium.premium_until?.toISOString()).toBe(second.premium_until);
  });

  it('rejects guest accounts and enforces single-owner per original_txn_id (409)', async () => {
    const now = new Date('2026-12-09T12:00:00.000Z');

    await expect(
      service.verifyPurchase({
        userId: 'g_1',
        subType: 'guest',
        store: 'google',
        productId: 'pro_monthly',
        purchaseToken: 'fake:active:30',
        idempotencyKey: 'idem_g1',
        now,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });

    await service.verifyPurchase({
      userId: 'u_owner',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:active:30',
      idempotencyKey: 'idem_owner',
      now,
    });

    try {
      await service.verifyPurchase({
        userId: 'u_other',
        subType: 'user',
        store: 'google',
        productId: 'pro_monthly',
        purchaseToken: 'fake:active:30',
        idempotencyKey: 'idem_other',
        now,
      });
      fail('Expected SUBSCRIPTION_OWNED_BY_OTHER');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.SUBSCRIPTION_OWNED_BY_OTHER);
      expect((err as AppException).getStatus()).toBe(409);
    }

    expect(await prisma.subscription.count()).toBe(1);
    expect(await prisma.userPremium.findUnique({ where: { user_id: 'u_other' } })).toBeNull();
  });

  it('handles every status combination in DB and transitions premium true -> false cleanly', async () => {
    const now = new Date('2026-12-09T12:00:00.000Z');
    const statuses: SubscriptionStatus[] = ['active', 'grace', 'expired', 'cancelled', 'refunded'];

    for (const status of statuses) {
      const userId = `u_${status}_future`;
      const res = await service.verifyPurchase({
        userId,
        subType: 'user',
        store: 'google',
        productId: 'pro_monthly',
        purchaseToken: `fake:${status}:10`,
        idempotencyKey: `idem_${status}`,
        now,
      });
      const expected = status === 'active' || status === 'grace';
      expect(res.premium).toBe(expected);
      expect(await prisma.outbox.count()).toBe(expected ? 1 : 0);
      await prisma.$executeRawUnsafe('TRUNCATE TABLE "outbox"');
    }

    // Transition existing active subscription to refunded -> emits premium.changed(false)
    const txnId = (
      await prisma.subscription.findFirstOrThrow({ where: { user_id: 'u_active_future' } })
    ).original_txn_id;

    const updated = await txHelper.runInTransaction((tx) =>
      service.upsertSubscriptionAndRecomputeInTx(tx, {
        userId: 'u_active_future',
        store: 'google',
        productId: 'pro_monthly',
        originalTxnId: txnId,
        status: 'refunded',
        currentPeriodEnd: new Date(now.getTime() + 10 * MS_PER_DAY),
        autoRenew: false,
        rawReceipt: { event: 'refund' },
        traceId: 'tr_refund',
        now,
      }),
    );

    expect(updated.recompute).toEqual({
      premium: false,
      premium_until: null,
      event_emitted: true,
    });

    const outbox = await prisma.outbox.findMany();
    expect(outbox).toHaveLength(1);
    expect(outbox[0].payload).toMatchObject({
      type: 'premium.changed',
      producer: 'subscription-service',
      payload: { user_id: 'u_active_future', premium: false, premium_until: null },
    });
    expect(contractValidator.validate('premium.changed', outbox[0].payload)).toEqual({
      valid: true,
    });
  });

  it('rejects invalid fake token with RECEIPT_INVALID (422) without writing DB rows', async () => {
    await expect(
      service.verifyPurchase({
        userId: 'u_bad',
        subType: 'user',
        store: 'google',
        productId: 'pro_monthly',
        purchaseToken: 'fake:broken:xyz',
        idempotencyKey: 'idem_bad',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.RECEIPT_INVALID });

    expect(await prisma.subscription.count()).toBe(0);
    expect(await prisma.receipt.count()).toBe(0);
    expect(await prisma.outbox.count()).toBe(0);
    expect(await prisma.idempotencyKey.count()).toBe(0);
  });
});
