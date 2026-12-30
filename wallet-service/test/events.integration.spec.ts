if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import { AppConfig, validateEnv } from '../src/common/config/app.config';
import {
  COIN_CONFIG_PROVIDER,
  FileCoinConfigProvider,
  FileShopConfigProvider,
  SHOP_CONFIG_PROVIDER,
} from '../src/common/config/wallet-config.provider';
import { MetricsModule } from '../src/common/metrics/metrics.module';
import { ContractValidatorService } from '../src/modules/events/contract-validator.service';
import {
  dlqNameFor,
  EventConsumerService,
  EVENTS_EXCHANGE,
  queueNameFor,
} from '../src/modules/events/event-consumer.service';
import { EventsModule } from '../src/modules/events/events.module';
import { OutboxRelayService } from '../src/modules/events/outbox-relay.service';
import { WalletEventsHandler } from '../src/modules/events/wallet-events.handler';
import { HoldsModule } from '../src/modules/holds/holds.module';
import { HoldsService } from '../src/modules/holds/holds.service';
import { LedgerModule } from '../src/modules/ledger/ledger.module';
import { LedgerService } from '../src/modules/ledger/ledger.service';
import { ShopModule } from '../src/modules/shop/shop.module';
import { ShopService } from '../src/modules/shop/shop.service';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(180_000);

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeEnvelope<T>(
  type: string,
  producer: string,
  payload: T,
  eventId = `ev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
) {
  return {
    event_id: eventId,
    type,
    version: 1,
    occurred_at: '2026-12-09T09:00:00Z',
    producer,
    trace_id: `tr_${eventId}`,
    payload,
  };
}

describe('Wallet Events & Outbox Integration (PostgreSQL + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let prisma: PrismaService;
  let ledgerService: LedgerService;
  let holdsService: HoldsService;
  let shopService: ShopService;
  let consumerService: EventConsumerService;
  let outboxRelay: OutboxRelayService;
  let eventsHandler: WalletEventsHandler;
  let contractValidator: ContractValidatorService;
  let rmqUrl: string;

  const originalEnv = { ...process.env };

  async function publishToExchange(routingKey: string, body: unknown): Promise<void> {
    const conn = await amqp.connect(rmqUrl);
    try {
      const ch = await conn.createConfirmChannel();
      await ch.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
      await new Promise<void>((resolve, reject) => {
        ch.publish(
          EVENTS_EXCHANGE,
          routingKey,
          Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'),
          { persistent: true, contentType: 'application/json' },
          (err) => (err ? reject(err) : resolve()),
        );
      });
      await ch.close();
    } finally {
      await conn.close();
    }
  }

  async function readOneFromQueue(queueName: string): Promise<Record<string, unknown> | null> {
    const conn = await amqp.connect(rmqUrl);
    conn.on('error', () => undefined);
    try {
      const ch = await conn.createChannel();
      ch.on('error', () => undefined);
      const msg = await ch.get(queueName, { noAck: true });
      await ch.close().catch(() => undefined);
      if (!msg) return null;
      return JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>;
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  async function purgeTestQueues(): Promise<void> {
    const conn = await amqp.connect(rmqUrl);
    conn.on('error', () => undefined);
    try {
      const types = [
        'activity.verified',
        'activity.flagged',
        'activity.rejected',
        'activity.deleted',
        'appeal.resolved',
        'level.cleared',
        'rank.changed',
        'account.merged',
        'subject.deleted',
      ] as const;
      const ch = await conn.createChannel();
      ch.on('error', () => undefined);
      for (const t of types) {
        await ch.purgeQueue(queueNameFor(t));
        await ch.purgeQueue(dlqNameFor(t));
      }
      await ch.close().catch(() => undefined);
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  beforeAll(async () => {
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withStartupTimeout(120_000)
      .start();
    rmqContainer = await new RabbitMQContainer('rabbitmq:3-management-alpine')
      .withStartupTimeout(120_000)
      .start();

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    rmqUrl = rmqContainer.getAmqpUrl();

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '25';
    process.env.RABBITMQ_URL = rmqUrl;
    process.env.IDENTITY_JWKS_URL = 'http://localhost:3001/.well-known/jwks.json';
    process.env.INTERNAL_API_TOKEN = 'events-integration-internal-token-12345';
    process.env.COIN_CONFIG_PATH = path.resolve(serviceRoot, 'config/coin-config.json');
    process.env.SHOP_CONFIG_PATH = path.resolve(serviceRoot, 'config/shop-config.json');
    process.env.RETRY_DELAYS_MS = '60,60,60,60,60';
    process.env.OUTBOX_POLL_INTERVAL_MS = '60';
    process.env.MERGE_BATCH_SIZE = '2';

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
      imports: [
        TestConfigModule,
        MetricsModule,
        PrismaModule,
        LedgerModule,
        HoldsModule,
        ShopModule,
        EventsModule,
      ],
    }).compile();

    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    ledgerService = moduleRef.get(LedgerService);
    holdsService = moduleRef.get(HoldsService);
    shopService = moduleRef.get(ShopService);
    consumerService = moduleRef.get(EventConsumerService);
    outboxRelay = moduleRef.get(OutboxRelayService);
    eventsHandler = moduleRef.get(WalletEventsHandler);
    contractValidator = moduleRef.get(ContractValidatorService);

    await waitFor(async () => {
      const conn = await amqp.connect(rmqUrl);
      conn.on('error', () => undefined);
      try {
        const ch = await conn.createChannel();
        ch.on('error', () => undefined);
        const q = await ch.checkQueue(queueNameFor('subject.deleted'));
        const dlq = await ch.checkQueue(dlqNameFor('subject.deleted'));
        await ch.close().catch(() => undefined);
        return q.consumerCount >= 1 && dlq !== null;
      } catch {
        return false;
      } finally {
        await conn.close().catch(() => undefined);
      }
    });
  });

  afterAll(async () => {
    await consumerService?.onModuleDestroy();
    await outboxRelay?.onModuleDestroy();
    await prisma?.$disconnect();
    await Promise.all([pgContainer?.stop(), rmqContainer?.stop()]);
    process.env = originalEnv;
  });

  beforeEach(async () => {
    await purgeTestQueues();
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "outbox" RESTART IDENTITY`);
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "consumable_usages", "user_equipped", "shop_item_audit_logs", "ledger_status_history", "purchases", "ledger", "balances", "holds", "pace_baselines", "owner_tiers", "processed_events", "wallet_aliases", "reconciliation_runs" RESTART IDENTITY CASCADE`,
    );
  });

  it('happy-path: processes all 7 consumed event types via RabbitMQ and validates outgoing outbox events', async () => {
    // 1. rank.changed
    await publishToExchange(
      'rank.changed',
      makeEnvelope('rank.changed', 'progression-service', {
        user_id: 'u_happy',
        type: 'run',
        tier: 'expert',
      }),
    );
    await waitFor(async () => {
      const tier = await prisma.ownerTier.findUnique({
        where: { owner_id_type: { owner_id: 'u_happy', type: 'run' } },
      });
      return tier?.tier === 'expert';
    });

    // 2. activity.verified -> 5km run at expert (1.2x) = 48 coins, ref_id = activity_id
    await publishToExchange(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'a_happy_1',
        owner_id: 'u_happy',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        best_km_s: 290,
        splits: [295, 300, 305],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );
    await waitFor(async () => (await ledgerService.getBalance('u_happy')) === 48);

    const creditOutbox = await prisma.outbox.findFirst({
      where: { topic: 'coins.credited' },
    });
    expect(creditOutbox).not.toBeNull();
    expect(contractValidator.validate('coins.credited', creditOutbox!.payload)).toEqual({
      valid: true,
    });
    expect((creditOutbox!.payload as { payload: { ref_id: string } }).payload.ref_id).toBe(
      'a_happy_1',
    );

    // 3. level.cleared -> key level:u_happy:3, ref_id = 'level:3'
    await publishToExchange(
      'level.cleared',
      makeEnvelope('level.cleared', 'progression-service', {
        user_id: 'u_happy',
        level: 3,
        activity_id: 'a_happy_1',
        coin_reward: 25,
      }),
    );
    await waitFor(async () => (await ledgerService.getBalance('u_happy')) === 73);
    const lvlLedger = await prisma.ledger.findUnique({
      where: { idempotency_key: 'level:u_happy:3' },
    });
    expect(lvlLedger?.ref_id).toBe('level:3');

    // 4. activity.flagged + 5. appeal.resolved (upheld -> forfeited)
    await publishToExchange(
      'activity.flagged',
      makeEnvelope('activity.flagged', 'verification-service', {
        activity_id: 'a_happy_flag',
        owner_id: 'u_happy',
        owner_type: 'user',
        type: 'walk',
        started_at: '2026-12-09T08:30:00Z',
        distance_m: 2000,
        duration_s: 1200,
        avg_pace_s_per_km: 600,
        risk_level: 'high',
        config_version: 1,
      }),
    );
    await waitFor(
      async () =>
        (await prisma.hold.findUnique({ where: { activity_id: 'a_happy_flag' } })) !== null,
    );

    await publishToExchange(
      'appeal.resolved',
      makeEnvelope('appeal.resolved', 'verification-service', {
        appeal_id: 'ap_happy',
        activity_id: 'a_happy_flag',
        user_id: 'u_happy',
        outcome: 'upheld',
      }),
    );
    await waitFor(
      async () =>
        (await prisma.hold.findUnique({ where: { activity_id: 'a_happy_flag' } }))?.state ===
        'forfeited',
    );
    expect(await ledgerService.getBalance('u_happy')).toBe(73);

    // 6. account.merged
    await ledgerService.credit({
      owner_id: 'g_happy',
      owner_type: 'guest',
      amount: 30,
      reason: 'adjustment',
      idempotency_key: 'seed-g-happy',
    });
    await publishToExchange(
      'account.merged',
      makeEnvelope('account.merged', 'identity-service', {
        merge_id: 'm_happy',
        guest_id: 'g_happy',
        user_id: 'u_happy',
      }),
    );
    await waitFor(async () => (await ledgerService.getBalance('u_happy')) === 103);
    expect(await ledgerService.getBalance('g_happy')).toBe(0);

    // 7. subject.deleted
    await publishToExchange(
      'subject.deleted',
      makeEnvelope('subject.deleted', 'identity-service', {
        subject_id: 'u_happy',
        subject_type: 'user',
      }),
    );
    await waitFor(
      async () => (await prisma.ledger.count({ where: { owner_id: 'u_happy' } })) === 0,
    );
  });

  it('duplicate delivery credits once', async () => {
    const ev = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'a_dup_1',
        owner_id: 'u_dup',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        best_km_s: null,
        splits: [300],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      'ev_dup_same_id',
    );

    await publishToExchange('activity.verified', ev);
    await publishToExchange('activity.verified', ev);
    await publishToExchange('activity.verified', { ...ev, event_id: 'ev_dup_new_id' });

    await waitFor(async () => (await prisma.processedEvent.count()) === 2);
    expect(await ledgerService.getBalance('u_dup')).toBe(40);
    expect(await prisma.ledger.count({ where: { owner_id: 'u_dup' } })).toBe(1);
  });

  it('reordering: flagged then verified releases existing hold with original amount without recomputing', async () => {
    await publishToExchange(
      'activity.flagged',
      makeEnvelope('activity.flagged', 'verification-service', {
        activity_id: 'a_re_fv',
        owner_id: 'u_re_fv',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        risk_level: 'medium',
        config_version: 1,
      }),
    );
    await waitFor(
      async () => (await prisma.hold.findUnique({ where: { activity_id: 'a_re_fv' } })) !== null,
    );

    // Upgrade tier before verified arrives -> hold amount (40) must NOT be recomputed
    await publishToExchange(
      'rank.changed',
      makeEnvelope('rank.changed', 'progression-service', {
        user_id: 'u_re_fv',
        type: 'run',
        tier: 'grandmaster',
      }),
    );
    await waitFor(
      async () =>
        (
          await prisma.ownerTier.findUnique({
            where: { owner_id_type: { owner_id: 'u_re_fv', type: 'run' } },
          })
        )?.tier === 'grandmaster',
    );

    await publishToExchange(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'a_re_fv',
        owner_id: 'u_re_fv',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        best_km_s: null,
        splits: [300],
        room_id: null,
        risk_level: 'medium',
        config_version: 1,
        source: 'review',
      }),
    );

    await waitFor(
      async () =>
        (await prisma.hold.findUnique({ where: { activity_id: 'a_re_fv' } }))?.state === 'released',
    );
    expect(await ledgerService.getBalance('u_re_fv')).toBe(40);
  });

  it('reordering: verified then flagged credits once and ignores late activity.flagged', async () => {
    await publishToExchange(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'a_re_vf',
        owner_id: 'u_re_vf',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        best_km_s: null,
        splits: [300],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );
    await waitFor(async () => (await ledgerService.getBalance('u_re_vf')) === 40);

    const lateFlagged = makeEnvelope(
      'activity.flagged',
      'verification-service',
      {
        activity_id: 'a_re_vf',
        owner_id: 'u_re_vf',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        risk_level: 'medium',
        config_version: 1,
      },
      'ev_late_flagged',
    );
    await publishToExchange('activity.flagged', lateFlagged);
    await waitFor(
      async () =>
        (await prisma.processedEvent.findUnique({ where: { event_id: 'ev_late_flagged' } })) !==
        null,
    );

    expect(await prisma.hold.findUnique({ where: { activity_id: 'a_re_vf' } })).toBeNull();
    expect(await ledgerService.getBalance('u_re_vf')).toBe(40);
  });

  it('reordering: appeal.resolved before activity.flagged retries with delay and releases once hold arrives', async () => {
    await publishToExchange(
      'appeal.resolved',
      makeEnvelope('appeal.resolved', 'verification-service', {
        appeal_id: 'ap_early',
        activity_id: 'a_early_ap',
        user_id: 'u_early_ap',
        outcome: 'overturned',
      }),
    );

    // Let first attempt hit retry queue, then publish activity.flagged
    await new Promise((r) => setTimeout(r, 40));
    await publishToExchange(
      'activity.flagged',
      makeEnvelope('activity.flagged', 'verification-service', {
        activity_id: 'a_early_ap',
        owner_id: 'u_early_ap',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        risk_level: 'medium',
        config_version: 1,
      }),
    );

    await waitFor(
      async () =>
        (await prisma.hold.findUnique({ where: { activity_id: 'a_early_ap' } }))?.state ===
        'released',
    );
    expect(await ledgerService.getBalance('u_early_ap')).toBe(40);
  });

  it('appeal.resolved retry exhaustion: retries 5 times then dead-letters when hold never arrives', async () => {
    const beforeDlq = consumerService.getDeadLetterCount('appeal.resolved');
    await publishToExchange(
      'appeal.resolved',
      makeEnvelope('appeal.resolved', 'verification-service', {
        appeal_id: 'ap_missing',
        activity_id: 'a_never_flagged',
        user_id: 'u_missing',
        outcome: 'overturned',
      }),
    );

    await waitFor(
      async () => consumerService.getDeadLetterCount('appeal.resolved') === beforeDlq + 1,
    );
    const dlqMsg = await readOneFromQueue(dlqNameFor('appeal.resolved'));
    expect(dlqMsg).not.toBeNull();
    expect((dlqMsg as { payload: { appeal_id: string } }).payload.appeal_id).toBe('ap_missing');
  });

  it('zero-amount hold release writes no ledger row and updates no pace baseline', async () => {
    await publishToExchange(
      'activity.flagged',
      makeEnvelope('activity.flagged', 'verification-service', {
        activity_id: 'a_zero_ev',
        owner_id: 'u_zero_ev',
        owner_type: 'user',
        type: 'treadmill',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 100,
        duration_s: 30,
        avg_pace_s_per_km: 300,
        risk_level: 'medium',
        config_version: 1,
      }),
    );
    await waitFor(
      async () => (await prisma.hold.findUnique({ where: { activity_id: 'a_zero_ev' } })) !== null,
    );

    await publishToExchange(
      'appeal.resolved',
      makeEnvelope('appeal.resolved', 'verification-service', {
        appeal_id: 'ap_zero_ev',
        activity_id: 'a_zero_ev',
        user_id: 'u_zero_ev',
        outcome: 'overturned',
      }),
    );
    await waitFor(
      async () =>
        (await prisma.hold.findUnique({ where: { activity_id: 'a_zero_ev' } }))?.state ===
        'released',
    );
    expect(await prisma.ledger.count({ where: { owner_id: 'u_zero_ev' } })).toBe(0);
    expect(await prisma.paceBaseline.count({ where: { owner_id: 'u_zero_ev' } })).toBe(0);
  });

  it('late activity.verified for a merged guest credits the user', async () => {
    await publishToExchange(
      'account.merged',
      makeEnvelope('account.merged', 'identity-service', {
        merge_id: 'm_late_guest',
        guest_id: 'g_late',
        user_id: 'u_late',
      }),
    );
    await waitFor(
      async () => (await prisma.walletAlias.findUnique({ where: { guest_id: 'g_late' } })) !== null,
    );

    await publishToExchange(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'a_late_guest',
        owner_id: 'g_late',
        owner_type: 'guest',
        type: 'run',
        started_at: '2026-12-09T07:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        best_km_s: null,
        splits: [300],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );

    await waitFor(async () => (await ledgerService.getBalance('u_late')) === 40);
    expect(await ledgerService.getBalance('g_late')).toBe(0);
  });

  it('account.merged replay changes nothing and publishes account.merge.acked once', async () => {
    await ledgerService.credit({
      owner_id: 'g_rep',
      owner_type: 'guest',
      amount: 120,
      reason: 'adjustment',
      idempotency_key: 'seed-g-rep',
    });
    await holdsService.handleActivityFlagged({
      activity_id: 'a_g_rep_hold',
      owner_id: 'g_rep',
      owner_type: 'guest',
      type: 'run',
      distance_m: 5000,
      duration_s: 1500,
      avg_pace_s_per_km: 300,
    });
    await ledgerService.credit({
      owner_id: 'u_rep',
      owner_type: 'user',
      amount: 60,
      reason: 'adjustment',
      idempotency_key: 'seed-u-rep',
    });
    await shopService.purchase({
      owner_id: 'u_rep',
      owner_type: 'user',
      item_id: 'route_amber',
      idempotency_key: 'u-rep-buy',
    });

    const mergeEv1 = makeEnvelope(
      'account.merged',
      'identity-service',
      { merge_id: 'm_rep', guest_id: 'g_rep', user_id: 'u_rep' },
      'ev_merge_1',
    );
    const mergeEv2 = makeEnvelope(
      'account.merged',
      'identity-service',
      { merge_id: 'm_rep', guest_id: 'g_rep', user_id: 'u_rep' },
      'ev_merge_2',
    );

    await publishToExchange('account.merged', mergeEv1);
    await waitFor(async () => (await ledgerService.getBalance('u_rep')) === 120);

    await publishToExchange('account.merged', mergeEv2);
    await waitFor(
      async () =>
        (await prisma.processedEvent.findUnique({ where: { event_id: 'ev_merge_2' } })) !== null,
    );

    expect(await ledgerService.getBalance('u_rep')).toBe(120);
    expect(await ledgerService.getBalance('g_rep')).toBe(0);
    expect(await prisma.outbox.count({ where: { topic: 'account.merge.acked' } })).toBe(1);
    expect(
      (await prisma.hold.findUnique({ where: { activity_id: 'a_g_rep_hold' } }))?.owner_id,
    ).toBe('u_rep');
  });

  it('concurrency: account.merged concurrent with a debit does not deadlock and preserves total coins', async () => {
    await ledgerService.credit({
      owner_id: 'g_cc',
      owner_type: 'guest',
      amount: 100,
      reason: 'adjustment',
      idempotency_key: 'seed-g-cc',
    });
    await ledgerService.credit({
      owner_id: 'u_cc',
      owner_type: 'user',
      amount: 50,
      reason: 'adjustment',
      idempotency_key: 'seed-u-cc',
    });

    const mergePromise = eventsHandler.handleEnvelope(
      'account.merged',
      makeEnvelope('account.merged', 'identity-service', {
        merge_id: 'm_cc',
        guest_id: 'g_cc',
        user_id: 'u_cc',
      }),
    );

    const debitAttempts = Array.from({ length: 10 }, (_, i) =>
      ledgerService
        .debit({
          owner_id: 'g_cc',
          owner_type: 'guest',
          amount: 10,
          reason: 'level_skip',
          ref_id: `cc_${i}`,
          idempotency_key: `cc-deb-${i}`,
        })
        .then(() => 10)
        .catch(() => 0),
    );

    const [, debitedAmounts] = await Promise.all([mergePromise, Promise.all(debitAttempts)]);
    await waitFor(
      async () => (await prisma.walletAlias.findUnique({ where: { guest_id: 'g_cc' } })) !== null,
    );

    const totalDebited = debitedAmounts.reduce((acc, v) => acc + v, 0);
    const finalUserBal = await ledgerService.getBalance('u_cc');
    const finalGuestBal = await ledgerService.getBalance('g_cc');

    expect(finalGuestBal).toBe(0);
    expect(finalUserBal + totalDebited).toBe(150);
  });

  it('subject.deleted purges in bounded batches with allow_purge and is safe to repeat', async () => {
    await ledgerService.credit({
      owner_id: 'u_purge_b',
      owner_type: 'user',
      amount: 500,
      reason: 'adjustment',
      idempotency_key: 'pb-1',
    });
    for (let i = 0; i < 4; i++) {
      await shopService.purchase({
        owner_id: 'u_purge_b',
        owner_type: 'user',
        item_id: 'streak_freeze',
        idempotency_key: `pb-buy-${i}`,
      });
    }
    // 5 ledger rows & 4 purchase rows with MERGE_BATCH_SIZE=2 -> multiple batches
    expect(await prisma.ledger.count({ where: { owner_id: 'u_purge_b' } })).toBe(5);
    expect(await prisma.purchase.count({ where: { owner_id: 'u_purge_b' } })).toBe(4);

    await publishToExchange(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: 'u_purge_b', subject_type: 'user' },
        'ev_purge_1',
      ),
    );
    await waitFor(
      async () =>
        (await prisma.processedEvent.findUnique({ where: { event_id: 'ev_purge_1' } })) !== null,
    );
    expect(await prisma.ledger.count({ where: { owner_id: 'u_purge_b' } })).toBe(0);
    expect(await prisma.purchase.count({ where: { owner_id: 'u_purge_b' } })).toBe(0);
    expect(await prisma.balance.findUnique({ where: { owner_id: 'u_purge_b' } })).toBeNull();

    // Repeat with new event_id
    await publishToExchange(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: 'u_purge_b', subject_type: 'user' },
        'ev_purge_2',
      ),
    );
    await waitFor(
      async () =>
        (await prisma.processedEvent.findUnique({ where: { event_id: 'ev_purge_2' } })) !== null,
    );
  });

  it('contract validation dead-letters invalid payloads (including activity.flagged missing measurements)', async () => {
    const beforeDlq = consumerService.getDeadLetterCount('activity.flagged');
    await publishToExchange('activity.flagged', {
      event_id: 'ev_bad_flagged',
      type: 'activity.flagged',
      version: 1,
      occurred_at: '2026-12-09T09:00:00Z',
      producer: 'verification-service',
      trace_id: 'tr_bad',
      payload: {
        activity_id: 'a_bad_flag',
        owner_id: 'u_bad',
        owner_type: 'user',
        type: 'run',
        risk_level: 'high',
      },
    });

    await waitFor(
      async () => consumerService.getDeadLetterCount('activity.flagged') === beforeDlq + 1,
    );
    const dlqMsg = await readOneFromQueue(dlqNameFor('activity.flagged'));
    expect(dlqMsg).not.toBeNull();
    expect(await prisma.hold.findUnique({ where: { activity_id: 'a_bad_flag' } })).toBeNull();
  });

  it('outbox relay publishes with publisher confirms and survives a broker restart', async () => {
    // Subscribe a test queue to chalobhaage.events to observe published outbox events
    const testQueue = 'test.wallet.outbox.observer';
    const setupConn = await amqp.connect(rmqUrl);
    const setupCh = await setupConn.createChannel();
    await setupCh.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    await setupCh.assertQueue(testQueue, { durable: true });
    await setupCh.bindQueue(testQueue, EVENTS_EXCHANGE, '#');
    await setupCh.close();
    await setupConn.close();

    // 1. Publish before broker restart
    await ledgerService.credit({
      owner_id: 'u_relay',
      owner_type: 'user',
      amount: 200,
      reason: 'adjustment',
      idempotency_key: 'relay-c1',
    });

    await waitFor(async () => (await prisma.outbox.count({ where: { published_at: null } })) === 0);
    const firstMsg = await readOneFromQueue(testQueue);
    expect(firstMsg).not.toBeNull();
    expect(contractValidator.validate('coins.credited', firstMsg)).toEqual({ valid: true });

    // 2. Restart RabbitMQ broker inside container (preserving port mapping) and purchase while/after restart
    execFileSync('docker', ['exec', rmqContainer.getId(), 'rabbitmqctl', 'stop_app'], {
      stdio: 'pipe',
    });
    execFileSync('docker', ['exec', rmqContainer.getId(), 'rabbitmqctl', 'start_app'], {
      stdio: 'pipe',
    });

    await shopService.purchase({
      owner_id: 'u_relay',
      owner_type: 'user',
      item_id: 'route_amber',
      idempotency_key: 'relay-buy-1',
    });

    // Wait for OutboxRelayService to reconnect and flush coins.debited + shop.purchased
    await waitFor(
      async () => (await prisma.outbox.count({ where: { published_at: null } })) === 0,
      30_000,
      200,
    );

    const publishedTopics = new Set<string>();
    await waitFor(
      async () => {
        const msg = await readOneFromQueue(testQueue);
        if (msg && typeof msg.type === 'string') {
          expect(contractValidator.validate(msg.type, msg)).toEqual({ valid: true });
          publishedTopics.add(msg.type);
        }
        return publishedTopics.has('coins.debited') && publishedTopics.has('shop.purchased');
      },
      15_000,
      50,
    );
  });

  it('reverses race activity coins on activity.rejected (forfeit hold) and activity.deleted after verify (idempotent debit)', async () => {
    // Case A: Flagged race run -> held coins forfeited immediately when activity.rejected arrives
    const flaggedRace = makeEnvelope(
      'activity.flagged',
      'verification-service',
      {
        activity_id: 'a_race_held_rej',
        owner_id: 'u_race_wallet_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1200,
        avg_pace_s_per_km: 240,
        room_id: 'rm_wallet_1',
        risk_level: 'high',
        config_version: 1,
      },
      'ev_race_flag_wallet_1',
    );
    await eventsHandler.handleEnvelope('activity.flagged', flaggedRace);

    const holdMid = await prisma.hold.findUnique({ where: { activity_id: 'a_race_held_rej' } });
    expect(holdMid?.state).toBe('held');
    expect((holdMid?.amount ?? 0) > 0).toBe(true);
    expect(await ledgerService.getBalance('u_race_wallet_1')).toBe(0);

    const rejRace = makeEnvelope(
      'activity.rejected',
      'verification-service',
      {
        activity_id: 'a_race_held_rej',
        owner_id: 'u_race_wallet_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T08:00:00Z',
        distance_m: 5000,
        duration_s: 1200,
        avg_pace_s_per_km: 240,
        room_id: 'rm_wallet_1',
        risk_level: 'high',
        config_version: 1,
        review_id: 'rev_wallet_1',
        source: 'review',
      },
      'ev_race_rej_wallet_1',
    );
    await eventsHandler.handleEnvelope('activity.rejected', rejRace);
    await eventsHandler.handleEnvelope('activity.rejected', {
      ...rejRace,
      event_id: 'ev_race_rej_wallet_1_dup',
    });

    const holdAfter = await prisma.hold.findUnique({ where: { activity_id: 'a_race_held_rej' } });
    expect(holdAfter?.state).toBe('forfeited');
    expect(holdAfter?.resolution).toBe('activity_rejected');
    const heldAgg = await prisma.hold.aggregate({
      where: { owner_id: 'u_race_wallet_1', state: 'held' },
      _sum: { amount: true },
    });
    expect(heldAgg._sum.amount ?? 0).toBe(0);
    expect(await ledgerService.getBalance('u_race_wallet_1')).toBe(0);

    // Case A2: Appeal overturned after activity.rejected -> restores forfeited coins ONCE
    const overturnEv = makeEnvelope(
      'appeal.resolved',
      'verification-service',
      {
        appeal_id: 'ap_race_rej_1',
        activity_id: 'a_race_held_rej',
        user_id: 'u_race_wallet_1',
        outcome: 'overturned',
      },
      'ev_race_overturn_wallet_1',
    );
    await eventsHandler.handleEnvelope('appeal.resolved', overturnEv);
    // Duplicate delivery (same and different event_id) and late activity.rejected replay must be no-ops
    await eventsHandler.handleEnvelope('appeal.resolved', overturnEv);
    await eventsHandler.handleEnvelope('appeal.resolved', {
      ...overturnEv,
      event_id: 'ev_race_overturn_wallet_1_dup',
    });
    await eventsHandler.handleEnvelope('activity.rejected', {
      ...rejRace,
      event_id: 'ev_race_rej_after_overturn_1',
    });

    const holdOverturned = await prisma.hold.findUnique({
      where: { activity_id: 'a_race_held_rej' },
    });
    expect(holdOverturned?.state).toBe('released');
    expect(holdOverturned?.resolution).toBe('appeal_overturned');
    expect(await ledgerService.getBalance('u_race_wallet_1')).toBe(holdMid?.amount);

    // Case B: Verified race run credited -> later deleted -> coins reversed exactly once
    await eventsHandler.handleEnvelope(
      'activity.verified',
      makeEnvelope(
        'activity.verified',
        'verification-service',
        {
          activity_id: 'a_race_cred_del',
          owner_id: 'u_race_wallet_2',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-09T08:00:00Z',
          distance_m: 5000,
          duration_s: 1500,
          avg_pace_s_per_km: 300,
          best_km_s: 280,
          splits: [300, 300],
          room_id: 'rm_wallet_2',
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
        'ev_race_ver_wallet_2',
      ),
    );
    const balBeforeDel = await ledgerService.getBalance('u_race_wallet_2');
    expect(balBeforeDel).toBeGreaterThan(0);

    await eventsHandler.handleEnvelope(
      'activity.deleted',
      makeEnvelope(
        'activity.deleted',
        'activity-service',
        {
          activity_id: 'a_race_cred_del',
          owner_id: 'u_race_wallet_2',
          owner_type: 'user',
          type: 'run',
          previous_status: 'verified',
          started_at: '2026-12-09T08:00:00Z',
          deleted_at: '2026-12-09T10:00:00Z',
        },
        'ev_race_del_wallet_2',
      ),
    );
    expect(await ledgerService.getBalance('u_race_wallet_2')).toBe(0);

    // Following activity.rejected cannot double-debit
    await eventsHandler.handleEnvelope('activity.rejected', {
      ...rejRace,
      event_id: 'ev_race_rej_after_del_2',
      payload: {
        ...rejRace.payload,
        activity_id: 'a_race_cred_del',
        owner_id: 'u_race_wallet_2',
        room_id: 'rm_wallet_2',
      },
    });
    expect(await ledgerService.getBalance('u_race_wallet_2')).toBe(0);
  });
});
