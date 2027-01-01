if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import { AppConfig } from '../src/common/config/app.config';
import { MetricsService } from '../src/common/metrics/metrics.service';
import { ContractValidatorService } from '../src/modules/events/contract-validator.service';
import {
  dlqNameFor,
  EventConsumerService,
  EVENTS_EXCHANGE,
  queueNameFor,
} from '../src/modules/events/event-consumer.service';
import { NotificationEventsHandler } from '../src/modules/events/notification-events.handler';
import { OutboxRelayService } from '../src/modules/events/outbox-relay.service';
import { NotificationWorkerService } from '../src/modules/notifications/notification-worker.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import {
  PUSH_PROVIDER,
  PushMessage,
  PushProvider,
  PushSendResult,
} from '../src/modules/push/push-provider.interface';
import { PrismaService } from '../src/prisma/prisma.service';
import { TransactionHelper } from '../src/prisma/transaction.helper';

jest.setTimeout(180_000);

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 20_000,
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
    occurred_at: '2026-12-10T09:00:00Z',
    producer,
    trace_id: `tr_${eventId}`,
    payload,
  };
}

describe('Notification Persistence, Consumers, Worker & Outbox Integration (PostgreSQL + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let app: INestApplication;
  let prisma: PrismaService;
  let txHelper: TransactionHelper;
  let appConfig: AppConfig;
  let metricsService: MetricsService;
  let notificationsService: NotificationsService;
  let workerService: NotificationWorkerService;
  let consumerService: EventConsumerService;
  let outboxRelay: OutboxRelayService;
  let eventsHandler: NotificationEventsHandler;
  let contractValidator: ContractValidatorService;
  let rmqUrl: string;

  const sentMessages: PushMessage[] = [];
  let customSendHandler: ((msg: PushMessage) => Promise<PushSendResult>) | null = null;

  const testPushProvider: PushProvider = {
    async send(message: PushMessage): Promise<PushSendResult> {
      sentMessages.push(message);
      if (customSendHandler) {
        return customSendHandler(message);
      }
      return { status: 'sent', messageId: `test_${sentMessages.length}` };
    },
  };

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
      const ch = await conn.createChannel();
      ch.on('error', () => undefined);
      const queues = [
        queueNameFor('activity.verified'),
        dlqNameFor('activity.verified'),
        dlqNameFor('badge.awarded'),
        'test.notification.outbox.observer',
      ];
      for (const q of queues) {
        await ch.purgeQueue(q).catch(() => undefined);
      }
      await ch.close().catch(() => undefined);
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  beforeAll(async () => {
    console.log('[integration] Starting PostgreSQL and RabbitMQ containers...');
    [pgContainer, rmqContainer] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine')
        .withStartupTimeout(120_000)
        .start()
        .then((c) => {
          console.log('[integration] PostgreSQL container started');
          return c;
        }),
      new RabbitMQContainer('rabbitmq:3-management-alpine')
        .withStartupTimeout(120_000)
        .start()
        .then((c) => {
          console.log('[integration] RabbitMQ container started');
          return c;
        }),
    ]);

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    rmqUrl = rmqContainer.getAmqpUrl();

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    console.log('[integration] Running prisma migrate deploy...');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });
    console.log('[integration] Prisma migrations deployed');

    process.env.NODE_ENV = 'test';
    process.env.PUSH_MODE = 'log';
    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '25';
    process.env.RABBITMQ_URL = rmqUrl;
    process.env.IDENTITY_JWKS_URL = 'http://localhost:3001/.well-known/jwks.json';
    process.env.INTERNAL_API_TOKEN = 'events-integration-internal-token-12345';
    process.env.TEMPLATES_CONFIG_PATH = path.resolve(serviceRoot, 'config/templates.json');
    process.env.RETRY_DELAYS_MS = '60,60,60,60,60';
    process.env.OUTBOX_POLL_INTERVAL_MS = '60';
    process.env.MERGE_BATCH_SIZE = '2';
    process.env.WORKER_POLL_INTERVAL_MS = '5000';
    process.env.WORKER_BATCH_SIZE = '20';
    process.env.MAX_DELIVERY_ATTEMPTS = '5';
    process.env.WORKER_RETRY_BASE_MS = '10';
    process.env.WORKER_RETRY_MAX_MS = '50';
    process.env.DISABLE_WORKERS = 'true';

    // Dynamic import of AppModule after env vars are configured
    const { AppModule } = await import('../src/app.module');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PUSH_PROVIDER)
      .useValue(testPushProvider)
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();

    prisma = moduleRef.get(PrismaService);
    txHelper = moduleRef.get(TransactionHelper);
    appConfig = moduleRef.get(AppConfig);
    metricsService = moduleRef.get(MetricsService);
    notificationsService = moduleRef.get(NotificationsService);
    workerService = moduleRef.get(NotificationWorkerService);
    consumerService = moduleRef.get(EventConsumerService);
    outboxRelay = moduleRef.get(OutboxRelayService);
    eventsHandler = moduleRef.get(NotificationEventsHandler);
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
    await app?.close();
    await Promise.all([pgContainer?.stop(), rmqContainer?.stop()]);
    process.env = originalEnv;
  });

  beforeEach(async () => {
    sentMessages.length = 0;
    customSendHandler = null;
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "device_tokens", "notification_prefs", "notifications", "outbox", "processed_events" RESTART IDENTITY CASCADE`,
    );
    await purgeTestQueues();
  });

  it('dedupe on redelivery: duplicate event deliveries enqueue and send only once', async () => {
    await notificationsService.registerDeviceToken('usr_dedupe', 'android', 'tok_dedupe_1');

    const envelope = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'act_d1',
        owner_id: 'usr_dedupe',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-10T08:00:00Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        best_km_s: 290,
        splits: [300, 300],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      'ev_dedupe_1',
    );

    await publishToExchange('activity.verified', envelope);
    await publishToExchange('activity.verified', envelope);

    await waitFor(
      async () => (await prisma.notification.count({ where: { subject_id: 'usr_dedupe' } })) === 1,
    );
    // Give RabbitMQ consumer a moment to finish acking the second message
    await new Promise((r) => setTimeout(r, 200));
    expect(await prisma.notification.count({ where: { subject_id: 'usr_dedupe' } })).toBe(1);
    // Consumer never calls pushProvider directly
    expect(sentMessages).toHaveLength(0);

    await workerService.processBatch();
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.body).toBe('Run verified');
  });

  it('prefs respected: notification is skipped when push_enabled is false', async () => {
    await notificationsService.registerDeviceToken('usr_muted', 'ios', 'tok_muted_1');
    await notificationsService.setPrefs('usr_muted', false);

    await eventsHandler.handleEnvelope(
      'badge.awarded',
      makeEnvelope(
        'badge.awarded',
        'progression-service',
        { user_id: 'usr_muted', badge_id: 'b_1' },
        'ev_muted_1',
      ),
    );

    await workerService.processBatch();
    expect(sentMessages).toHaveLength(0);

    const row = await prisma.notification.findFirstOrThrow({ where: { subject_id: 'usr_muted' } });
    expect(row.state).toBe('skipped');
  });

  it('invalid token disables the token', async () => {
    await notificationsService.registerDeviceToken('usr_badtok', 'android', 'tok_invalid_1');
    customSendHandler = async () => ({
      status: 'invalid_token',
      error: 'UNREGISTERED: token expired',
    });

    await eventsHandler.handleEnvelope(
      'badge.awarded',
      makeEnvelope(
        'badge.awarded',
        'progression-service',
        { user_id: 'usr_badtok', badge_id: 'b_2' },
        'ev_badtok_1',
      ),
    );

    await workerService.processBatch();

    const tokenRow = await prisma.deviceToken.findUniqueOrThrow({
      where: { token: 'tok_invalid_1' },
    });
    expect(tokenRow.disabled_at).not.toBeNull();

    const ntfRow = await prisma.notification.findFirstOrThrow({
      where: { subject_id: 'usr_badtok' },
    });
    expect(ntfRow.state).toBe('failed');
    expect(ntfRow.last_error).toBe('invalid_token');
  });

  it('retry then failed after 5 attempts with sanitized last_error', async () => {
    const secretToken = 'tok_retry_secret_xyz';
    await notificationsService.registerDeviceToken('usr_retry', 'android', secretToken);
    customSendHandler = async (msg) => ({
      status: 'retryable_error',
      error: `UNAVAILABLE: upstream failed for ${msg.token} "${msg.body}"`,
    });

    await eventsHandler.handleEnvelope(
      'activity.flagged',
      makeEnvelope(
        'activity.flagged',
        'verification-service',
        {
          activity_id: 'act_r1',
          owner_id: 'usr_retry',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-10T08:00:00Z',
          distance_m: 4000,
          duration_s: 900,
          avg_pace_s_per_km: 225,
          risk_level: 'high',
          config_version: 1,
        },
        'ev_retry_1',
      ),
    );

    for (let attempt = 1; attempt <= 5; attempt++) {
      // Ensure next_attempt_at is ready for deterministic step-by-step execution
      await prisma.$executeRaw`UPDATE "notifications" SET "next_attempt_at" = now() - interval '1 second' WHERE "subject_id" = 'usr_retry'`;
      await workerService.processBatch();
      const row = await prisma.notification.findFirstOrThrow({
        where: { subject_id: 'usr_retry' },
      });
      expect(row.attempts).toBe(attempt);
      expect(row.state).toBe(attempt < 5 ? 'queued' : 'failed');
      expect(row.last_error).toBe('retryable_error:unavailable');
      expect(row.last_error).not.toContain(secretToken);
      expect(row.last_error).not.toContain('Run needs review');
    }
    expect(sentMessages).toHaveLength(5);
  });

  it('two sender workers never send the same row twice', async () => {
    await notificationsService.registerDeviceToken('usr_race', 'android', 'tok_race_1');

    const deliveredEventIds: string[] = [];
    const slowProvider: PushProvider = {
      async send(msg: PushMessage): Promise<PushSendResult> {
        await new Promise((r) => setTimeout(r, 40));
        deliveredEventIds.push(msg.data?.badge_id ?? '');
        return { status: 'sent', messageId: `slow_${deliveredEventIds.length}` };
      },
    };

    const workerA = new NotificationWorkerService(
      txHelper,
      appConfig,
      metricsService,
      slowProvider,
    );
    const workerB = new NotificationWorkerService(
      txHelper,
      appConfig,
      metricsService,
      slowProvider,
    );

    for (let i = 1; i <= 6; i++) {
      await eventsHandler.handleEnvelope(
        'badge.awarded',
        makeEnvelope(
          'badge.awarded',
          'progression-service',
          { user_id: 'usr_race', badge_id: `badge_${i}` },
          `ev_race_${i}`,
        ),
      );
    }

    await Promise.all([workerA.processBatch(), workerB.processBatch()]);

    const rows = await prisma.notification.findMany({ where: { subject_id: 'usr_race' } });
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.state === 'sent' && r.attempts === 1)).toBe(true);
    expect(deliveredEventIds).toHaveLength(6);
    expect(new Set(deliveredEventIds).size).toBe(6);
  });

  it('guests only get verified and flagged notifications', async () => {
    await notificationsService.registerDeviceToken('gst_only', 'android', 'tok_guest_1');

    await eventsHandler.handleEnvelope(
      'activity.verified',
      makeEnvelope(
        'activity.verified',
        'verification-service',
        {
          activity_id: 'act_g1',
          owner_id: 'gst_only',
          owner_type: 'guest',
          type: 'run',
          started_at: '2026-12-10T08:00:00Z',
          distance_m: 3000,
          duration_s: 1000,
          avg_pace_s_per_km: 333,
          best_km_s: 320,
          splits: [330, 330, 340],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
        'ev_g_verified',
      ),
    );
    await eventsHandler.handleEnvelope(
      'activity.flagged',
      makeEnvelope(
        'activity.flagged',
        'verification-service',
        {
          activity_id: 'act_g2',
          owner_id: 'gst_only',
          owner_type: 'guest',
          type: 'run',
          started_at: '2026-12-10T08:10:00Z',
          distance_m: 3000,
          duration_s: 500,
          avg_pace_s_per_km: 166,
          risk_level: 'high',
          config_version: 1,
        },
        'ev_g_flagged',
      ),
    );
    await eventsHandler.handleEnvelope(
      'level.cleared',
      makeEnvelope(
        'level.cleared',
        'progression-service',
        {
          user_id: 'gst_only',
          owner_type: 'guest',
          level: 1,
          activity_id: 'act_g1',
          coin_reward: 50,
        },
        'ev_g_level',
      ),
    );
    await eventsHandler.handleEnvelope(
      'badge.awarded',
      makeEnvelope(
        'badge.awarded',
        'progression-service',
        { user_id: 'gst_only', owner_type: 'guest', badge_id: 'b_guest' },
        'ev_g_badge',
      ),
    );

    await workerService.processBatch();

    expect(sentMessages).toHaveLength(2);
    expect(sentMessages.map((m) => m.body).sort()).toEqual(['Run needs review', 'Run verified']);
  });

  it('token re-registration moves a token to another subject and clears disabled_at', async () => {
    const first = await notificationsService.registerDeviceToken(
      'usr_owner_1',
      'android',
      'shared_fcm_tok',
    );
    await prisma.deviceToken.update({
      where: { id: first.id },
      data: { disabled_at: new Date() },
    });

    const moved = await notificationsService.registerDeviceToken(
      'usr_owner_2',
      'ios',
      'shared_fcm_tok',
    );
    expect(moved.subject_id).toBe('usr_owner_2');
    expect(moved.platform).toBe('ios');
    expect(moved.disabled_at).toBeNull();
    expect(await prisma.deviceToken.count({ where: { token: 'shared_fcm_tok' } })).toBe(1);
  });

  it('merge moves tokens and prefs (user prefs win), acks once, and replay is idempotent', async () => {
    await notificationsService.registerDeviceToken('gst_m1', 'android', 'tok_merge_g1');
    await notificationsService.registerDeviceToken('gst_m1', 'ios', 'tok_merge_g2');
    await notificationsService.setPrefs('gst_m1', false);
    await notificationsService.setPrefs('usr_m1', true);

    await eventsHandler.handleEnvelope(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'm_100', guest_id: 'gst_m1', user_id: 'usr_m1' },
        'ev_merge_1',
      ),
    );

    // Replay with both same event_id and a different event_id for the same merge_id
    await eventsHandler.handleEnvelope(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'm_100', guest_id: 'gst_m1', user_id: 'usr_m1' },
        'ev_merge_1',
      ),
    );
    await eventsHandler.handleEnvelope(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'm_100', guest_id: 'gst_m1', user_id: 'usr_m1' },
        'ev_merge_2',
      ),
    );

    const userTokens = await prisma.deviceToken.findMany({ where: { subject_id: 'usr_m1' } });
    expect(userTokens).toHaveLength(2);
    expect(await prisma.deviceToken.count({ where: { subject_id: 'gst_m1' } })).toBe(0);

    // User prefs win (true) and guest pref removed
    const userPref = await prisma.notificationPref.findUniqueOrThrow({
      where: { subject_id: 'usr_m1' },
    });
    expect(userPref.push_enabled).toBe(true);
    expect(await prisma.notificationPref.count({ where: { subject_id: 'gst_m1' } })).toBe(0);

    // Only one account.merge.acked outbox row created
    const outboxRows = await prisma.outbox.findMany({ where: { topic: 'account.merge.acked' } });
    expect(outboxRows).toHaveLength(1);
    expect(contractValidator.validate('account.merge.acked', outboxRows[0]?.payload)).toEqual({
      valid: true,
    });
  });

  it('purge twice deletes tokens, prefs, and notifications in batches safely', async () => {
    await notificationsService.registerDeviceToken('usr_purge', 'android', 'tok_p1');
    await notificationsService.registerDeviceToken('usr_purge', 'ios', 'tok_p2');
    await notificationsService.registerDeviceToken('usr_purge', 'web', 'tok_p3');
    await notificationsService.setPrefs('usr_purge', false);

    for (let i = 1; i <= 5; i++) {
      await eventsHandler.handleEnvelope(
        'badge.awarded',
        makeEnvelope(
          'badge.awarded',
          'progression-service',
          { user_id: 'usr_purge', badge_id: `b_${i}` },
          `ev_p_${i}`,
        ),
      );
    }

    await eventsHandler.handleEnvelope(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: 'usr_purge', subject_type: 'user' },
        'ev_purge_1',
      ),
    );

    // Repeat purge with a new event_id
    await eventsHandler.handleEnvelope(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: 'usr_purge', subject_type: 'user' },
        'ev_purge_2',
      ),
    );

    expect(await prisma.deviceToken.count({ where: { subject_id: 'usr_purge' } })).toBe(0);
    expect(await prisma.notification.count({ where: { subject_id: 'usr_purge' } })).toBe(0);
    expect(await prisma.notificationPref.count({ where: { subject_id: 'usr_purge' } })).toBe(0);
  });

  it('invalid payload dead-lettered straight to DLQ', async () => {
    const beforeDlq = consumerService.getDeadLetterCount('badge.awarded');

    await publishToExchange(
      'badge.awarded',
      makeEnvelope(
        'badge.awarded',
        'progression-service',
        { user_id: 'usr_1' }, // missing required badge_id
        'ev_invalid_badge',
      ),
    );

    await waitFor(
      async () => consumerService.getDeadLetterCount('badge.awarded') === beforeDlq + 1,
    );

    const dlqMsg = await readOneFromQueue(dlqNameFor('badge.awarded'));
    expect(dlqMsg).not.toBeNull();
    expect(dlqMsg?.event_id).toBe('ev_invalid_badge');
  });

  it('the relay survives a broker restart', async () => {
    const testQueue = 'test.notification.outbox.observer';
    const setupConn = await amqp.connect(rmqUrl);
    const setupCh = await setupConn.createChannel();
    await setupCh.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    await setupCh.assertQueue(testQueue, { durable: true });
    await setupCh.bindQueue(testQueue, EVENTS_EXCHANGE, 'account.merge.acked');
    await setupCh.close();
    await setupConn.close();

    // 1. Publish merge ack before broker restart
    await eventsHandler.handleEnvelope(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'm_relay_1', guest_id: 'gst_r1', user_id: 'usr_r1' },
        'ev_relay_m1',
      ),
    );

    await waitFor(async () => (await prisma.outbox.count({ where: { published_at: null } })) === 0);
    const firstMsg = await readOneFromQueue(testQueue);
    expect(firstMsg).not.toBeNull();
    expect(contractValidator.validate('account.merge.acked', firstMsg)).toEqual({ valid: true });

    // 2. Restart RabbitMQ broker inside container (preserving port mapping)
    execFileSync('docker', ['exec', rmqContainer.getId(), 'rabbitmqctl', 'stop_app'], {
      stdio: 'pipe',
    });
    execFileSync('docker', ['exec', rmqContainer.getId(), 'rabbitmqctl', 'start_app'], {
      stdio: 'pipe',
    });

    // 3. Enqueue second merge ack after broker restart
    await eventsHandler.handleEnvelope(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'm_relay_2', guest_id: 'gst_r2', user_id: 'usr_r2' },
        'ev_relay_m2',
      ),
    );

    await waitFor(
      async () => (await prisma.outbox.count({ where: { published_at: null } })) === 0,
      30_000,
      200,
    );

    let secondMsg: Record<string, unknown> | null = null;
    await waitFor(
      async () => {
        secondMsg = await readOneFromQueue(testQueue);
        return secondMsg !== null;
      },
      15_000,
      50,
    );
    expect(contractValidator.validate('account.merge.acked', secondMsg)).toEqual({ valid: true });
    expect((secondMsg as unknown as { payload: { merge_id: string } }).payload.merge_id).toBe(
      'm_relay_2',
    );
    void outboxRelay;
  });

  it('consumes room.results_updated via RabbitMQ and creates one idempotent notification per affected member', async () => {
    const evId = 'ev_room_upd_rmq_1';
    const envelope = makeEnvelope(
      'room.results_updated',
      'room-service',
      {
        room_id: 'rm_int_1',
        results_version: 2,
        reason: 'runner_disqualified',
        trigger_activity_id: 'act_dq_1',
        trigger_subject_id: 'usr_rm_1',
        podium_ids: ['m_2'],
        affected_members: [
          {
            member_id: 'm_1',
            subject_id: 'usr_rm_1',
            subject_type: 'user',
            previous_rank: 1,
            new_rank: null,
            disqualified: true,
            restored: false,
            verification_state: 'disqualified',
          },
          {
            member_id: 'm_2',
            subject_id: 'usr_rm_2',
            subject_type: 'user',
            previous_rank: 2,
            new_rank: 1,
            disqualified: false,
            restored: false,
            verification_state: 'verified',
          },
        ],
      },
      evId,
    );

    await publishToExchange('room.results_updated', envelope);

    await waitFor(
      async () =>
        (await prisma.notification.count({
          where: { kind: 'room.results_updated', event_id: evId },
        })) === 2,
    );

    // Duplicate delivery of the exact same event must remain idempotent
    await publishToExchange('room.results_updated', envelope);
    await new Promise((r) => setTimeout(r, 300));

    const rows = await prisma.notification.findMany({
      where: { kind: 'room.results_updated', event_id: evId },
      orderBy: { subject_id: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.subject_id)).toEqual(['usr_rm_1', 'usr_rm_2']);
  });
});
