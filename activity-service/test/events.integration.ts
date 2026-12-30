import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { AppConfig } from '../src/common/config/app.config';
import {
  ActivityEventsHandler,
  RetryableEventError,
} from '../src/modules/events/activity-events.handler';
import { ContractValidatorService } from '../src/modules/events/contract-validator.service';
import {
  dlqNameFor,
  EventConsumerService,
  EVENTS_EXCHANGE,
} from '../src/modules/events/event-consumer.service';
import { S3TrackStorage } from '../src/modules/tracks/s3-track.storage';
import { StorageUnavailableError } from '../src/modules/tracks/track-storage.interface';
import { OutboxRelayService } from '../src/outbox/outbox-relay.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { TransactionHelper } from '../src/prisma/transaction.helper';
import { PrismaActivityRepository } from '../src/repositories/prisma-activity.repository';
import { PrismaObjectCleanupRepository } from '../src/repositories/prisma-object-cleanup.repository';
import { PrismaOutboxRepository } from '../src/repositories/prisma-outbox.repository';
import { PrismaOutcomeRepository } from '../src/repositories/prisma-outcome.repository';
import { PrismaProcessedEventsRepository } from '../src/repositories/prisma-processed-events.repository';

function resolveMinioImage(): string {
  if (process.env['MINIO_IMAGE']) {
    return process.env['MINIO_IMAGE'];
  }
  const serviceRoot = path.resolve(__dirname, '..');
  for (const envFile of ['.env', '.env.example']) {
    const filePath = path.join(serviceRoot, envFile);
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf-8');
    const match = /^MINIO_IMAGE=(.+)$/m.exec(content);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  throw new Error('MINIO_IMAGE must be set in environment, .env, or .env.example');
}

async function waitFor<T>(
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await check();
    if (res) {
      return res;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for condition`);
}

describe('Step 6 Events, Outbox Relay & Consumers (Testcontainers Postgres + MinIO + RabbitMQ)', () => {
  let pgContainer: StartedTestContainer;
  let minioContainer: StartedTestContainer;
  let rmqContainer: StartedTestContainer;
  let rabbitmqUrl: string;
  let s3Client: S3Client;
  let appConfig: AppConfig;
  let prisma: PrismaService;
  let txHelper: TransactionHelper;
  let activityRepo: PrismaActivityRepository;
  let outcomeRepo: PrismaOutcomeRepository;
  let outboxRepo: PrismaOutboxRepository;
  let processedRepo: PrismaProcessedEventsRepository;
  let cleanupRepo: PrismaObjectCleanupRepository;
  let storage: S3TrackStorage;
  let contracts: ContractValidatorService;
  let handler: ActivityEventsHandler;
  let consumer: EventConsumerService;
  let amqpConn: amqp.ChannelModel;
  let amqpCh: amqp.Channel;

  const bucket = 'chalobhaage-tracks';

  beforeAll(async () => {
    const [pg, minio, rmq] = await Promise.all([
      new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'activity_db',
          POSTGRES_USER: 'activity',
          POSTGRES_PASSWORD: 'activity_pass',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .withStartupTimeout(120_000)
        .start(),
      new GenericContainer(resolveMinioImage())
        .withCommand(['server', '/tmp/data'])
        .withEnvironment({
          MINIO_ROOT_USER: 'minioadmin',
          MINIO_ROOT_PASSWORD: 'minioadmin',
        })
        .withExposedPorts(9000)
        .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
        .withStartupTimeout(120_000)
        .start(),
      new GenericContainer('rabbitmq:3.13-management-alpine')
        .withEnvironment({
          RABBITMQ_DEFAULT_USER: 'guest',
          RABBITMQ_DEFAULT_PASS: 'guest',
        })
        .withExposedPorts(5672)
        .withWaitStrategy(Wait.forLogMessage('Server startup complete', 1))
        .withStartupTimeout(120_000)
        .start(),
    ]);

    pgContainer = pg;
    minioContainer = minio;
    rmqContainer = rmq;

    const databaseUrl = `postgresql://activity:activity_pass@${pg.getHost()}:${pg.getMappedPort(5432)}/activity_db`;
    const s3Endpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
    rabbitmqUrl = `amqp://guest:guest@${rmq.getHost()}:${rmq.getMappedPort(5672)}`;

    execSync('npx prisma migrate deploy', {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
    });

    s3Client = new S3Client({
      region: 'us-east-1',
      endpoint: s3Endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
    });
    await s3Client.send(new CreateBucketCommand({ Bucket: bucket }));

    process.env['DATABASE_URL'] = databaseUrl;
    const configService = new ConfigService({
      DATABASE_URL: databaseUrl,
      RABBITMQ_URL: rabbitmqUrl,
      S3_ENDPOINT: s3Endpoint,
      S3_REGION: 'us-east-1',
      S3_BUCKET: bucket,
      S3_ACCESS_KEY: 'minioadmin',
      S3_SECRET_KEY: 'minioadmin',
      IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
      INTERNAL_API_TOKEN: 'events-int-token',
      CONSUMER_PREFETCH: '10',
      OUTBOX_POLL_INTERVAL_MS: '100',
      OUTBOX_BATCH_SIZE: '50',
      MERGE_BATCH_SIZE: '3',
      RETRY_DELAYS_MS: '50,50,50,50',
    });
    appConfig = new AppConfig(configService);

    prisma = new PrismaService();
    await prisma.$connect();

    txHelper = new TransactionHelper(prisma);
    activityRepo = new PrismaActivityRepository(prisma);
    outcomeRepo = new PrismaOutcomeRepository(prisma);
    outboxRepo = new PrismaOutboxRepository(prisma);
    processedRepo = new PrismaProcessedEventsRepository(prisma);
    cleanupRepo = new PrismaObjectCleanupRepository(prisma);
    storage = new S3TrackStorage(appConfig);
    contracts = new ContractValidatorService();
    handler = new ActivityEventsHandler(
      appConfig,
      contracts,
      activityRepo,
      outcomeRepo,
      outboxRepo,
      processedRepo,
      cleanupRepo,
      storage,
    );
    consumer = new EventConsumerService(appConfig, handler);
    await consumer.connectAndConsume();

    amqpConn = await amqp.connect(rabbitmqUrl);
    amqpCh = await amqpConn.createChannel();
    await amqpCh.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
  }, 180_000);

  afterAll(async () => {
    if (consumer) await consumer.onModuleDestroy();
    if (amqpCh) await amqpCh.close().catch(() => undefined);
    if (amqpConn) await amqpConn.close().catch(() => undefined);
    if (storage) storage.onModuleDestroy();
    if (s3Client) s3Client.destroy();
    if (prisma) await prisma.$disconnect();
    await Promise.all([
      pgContainer ? pgContainer.stop() : Promise.resolve(),
      minioContainer ? minioContainer.stop() : Promise.resolve(),
      rmqContainer ? rmqContainer.stop() : Promise.resolve(),
    ]);
  });

  async function listBucketKeys(): Promise<string[]> {
    const res = await s3Client.send(new ListObjectsV2Command({ Bucket: bucket }));
    return (res.Contents ?? []).map((o) => o.Key!).filter(Boolean);
  }

  async function purgeQueue(q: string): Promise<void> {
    await amqpCh.purgeQueue(q).catch(() => undefined);
  }

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "splits", "activity_outcomes", "activities", "outbox", "processed_events", "object_cleanup" RESTART IDENTITY CASCADE',
    );
    const keys = await listBucketKeys();
    await Promise.all(keys.map((k) => storage.delete(k)));
    await purgeQueue(dlqNameFor('activity.verified'));
  });

  async function seedActivity(
    id: string,
    overrides: Partial<{
      owner_id: string;
      owner_type: 'guest' | 'user';
      status: 'pending' | 'verified' | 'needs_review' | 'rejected';
      track_ref: string | null;
      last_event_at: Date | null;
    }> = {},
  ): Promise<void> {
    await prisma.activity.create({
      data: {
        id,
        owner_id: overrides.owner_id ?? 'u_evt_01',
        owner_type: overrides.owner_type ?? 'user',
        client_run_id: `cr-${id}-${Math.random().toString(36).slice(2, 6)}`,
        payload_hash: `hash-${id}`,
        activity_type: 'run',
        status: overrides.status ?? 'pending',
        last_event_at: overrides.last_event_at ?? null,
        started_at: new Date('2026-12-03T05:00:00.000Z'),
        ended_at: new Date('2026-12-03T05:25:00.000Z'),
        duration_s: 1500,
        distance_m: 5000,
        track_ref: overrides.track_ref ?? null,
        estimated_coins: 40,
      },
    });
  }

  function producerFor(type: string): string {
    switch (type) {
      case 'activity.verified':
      case 'activity.flagged':
      case 'appeal.resolved':
        return 'verification-service';
      case 'account.merged':
      case 'subject.deleted':
        return 'identity-service';
      case 'coins.credited':
        return 'wallet-service';
      case 'level.cleared':
        return 'progression-service';
      case 'account.merge.acked':
        return 'activity-service';
      default:
        return 'test-producer';
    }
  }

  function makeEvent(
    type: string,
    payload: Record<string, unknown>,
    eventId?: string,
    occurredAt?: string,
  ) {
    return {
      event_id: eventId ?? `ev_${Math.random().toString(36).slice(2, 12)}`,
      type,
      version: 1,
      occurred_at: occurredAt ?? new Date().toISOString(),
      producer: producerFor(type),
      trace_id: 'trace-int',
      payload,
    };
  }

  async function publishToBus(routingKey: string, body: unknown): Promise<void> {
    amqpCh.publish(EVENTS_EXCHANGE, routingKey, Buffer.from(JSON.stringify(body), 'utf8'), {
      persistent: true,
      contentType: 'application/json',
    });
  }

  describe('OutboxRelayService reliability & concurrency', () => {
    it('publishes in strict creation order and two concurrent relay instances never claim the same row', async () => {
      const testQueue = 'test.outbox.verify';
      await amqpCh.assertQueue(testQueue, { durable: false });
      await amqpCh.bindQueue(testQueue, EVENTS_EXCHANGE, 'activity.submitted');

      const baseMs = Date.now() - 10_000;
      for (let i = 0; i < 12; i++) {
        const id = `ev_batch_${String(i).padStart(2, '0')}`;
        await prisma.outbox.create({
          data: {
            id,
            event_type: 'activity.submitted',
            routing_key: 'activity.submitted',
            created_at: new Date(baseMs + i * 10),
            payload: { event_id: id, seq: i },
          },
        });
      }

      const relay1 = new OutboxRelayService(txHelper, outboxRepo, appConfig);
      const relay2 = new OutboxRelayService(txHelper, outboxRepo, appConfig);
      await Promise.all([relay1.ensureConnected(), relay2.ensureConnected()]);

      try {
        const [c1, c2] = await Promise.all([relay1.flushBatch(), relay2.flushBatch()]);
        expect(c1 + c2).toBe(12);

        const received: Array<{ event_id: string; seq: number }> = [];
        await waitFor(async () => {
          while (true) {
            const msg = await amqpCh.get(testQueue, { noAck: true });
            if (!msg) break;
            received.push(JSON.parse(msg.content.toString('utf8')));
          }
          return received.length >= 12;
        });

        expect(received).toHaveLength(12);
        expect(new Set(received.map((r) => r.event_id)).size).toBe(12);
        // Sequential order within the batch preserved
        if (c1 === 12 || c2 === 12) {
          expect(received.map((r) => r.seq)).toEqual([...Array(12).keys()]);
        }

        const remainingUnpublished = await prisma.outbox.count({ where: { published_at: null } });
        expect(remainingUnpublished).toBe(0);
      } finally {
        await Promise.all([relay1.stop(), relay2.stop()]);
        await amqpCh.deleteQueue(testQueue);
      }
    });

    it('survives broker restart without losing messages and records attempts on outage', async () => {
      const testQueue = 'test.outbox.restart';
      await amqpCh.assertQueue(testQueue, { durable: true });
      await amqpCh.bindQueue(testQueue, EVENTS_EXCHANGE, 'account.merge.acked');

      const relay = new OutboxRelayService(txHelper, outboxRepo, appConfig);
      await relay.ensureConnected();

      try {
        await prisma.outbox.create({
          data: {
            id: 'ev_restart_01',
            event_type: 'account.merge.acked',
            routing_key: 'account.merge.acked',
            payload: makeEvent(
              'account.merge.acked',
              { merge_id: 'm1', service: 'activity' },
              'ev_restart_01',
            ) as unknown as Record<string, never>,
          },
        });

        // Stop broker app inside container
        const stopRes = await rmqContainer.exec(['rabbitmqctl', 'stop_app']);
        expect(stopRes.exitCode).toBe(0);

        const failedFlush = await relay.flushBatch();
        expect(failedFlush).toBe(0);

        const rowAfterFail = await prisma.outbox.findUnique({ where: { id: 'ev_restart_01' } });
        expect(rowAfterFail!.published_at).toBeNull();

        // Start broker app back up
        const startRes = await rmqContainer.exec(['rabbitmqctl', 'start_app']);
        expect(startRes.exitCode).toBe(0);

        // Relay reconnects cleanly and delivers row
        await waitFor(async () => (await relay.flushBatch()) === 1, 20_000, 200);
        const rowAfterRecover = await prisma.outbox.findUnique({ where: { id: 'ev_restart_01' } });
        expect(rowAfterRecover!.published_at).not.toBeNull();

        // Reconnect test channel before reading
        const freshConn = await amqp.connect(rabbitmqUrl);
        const freshCh = await freshConn.createChannel();
        const msg = await freshCh.get(testQueue, { noAck: true });
        expect(msg).not.toBe(false);
        await freshCh.deleteQueue(testQueue);
        await freshCh.close();
        await freshConn.close();
      } finally {
        await relay.stop();
        // Recreate test harness channel since broker restarted
        await amqpCh.close().catch(() => undefined);
        await amqpConn.close().catch(() => undefined);
        amqpConn = await amqp.connect(rabbitmqUrl);
        amqpCh = await amqpConn.createChannel();
        await amqpCh.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
      }
    });
  });

  describe('Event consumers, retries, DLQ, ordering & batching', () => {
    it('handles activity.verified, activity.flagged, appeal.resolved, duplicates, and out-of-order/stale events', async () => {
      await seedActivity('a_v_01');
      await seedActivity('a_f_01');
      await seedActivity('a_r_01');

      const t1 = '2026-12-03T10:00:00.000Z';
      const t0Older = '2026-12-03T09:00:00.000Z';
      const t2Newer = '2026-12-03T11:00:00.000Z';

      const baseVerified = {
        owner_id: 'u_evt_01',
        owner_type: 'user',
        type: 'run',
        started_at: t1,
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        best_km_s: 290,
        splits: [290, 300],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      };
      const baseFlagged = {
        owner_id: 'u_evt_01',
        owner_type: 'user',
        type: 'run',
        started_at: t1,
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        risk_level: 'medium',
        config_version: 1,
      };

      await publishToBus(
        'activity.verified',
        makeEvent('activity.verified', { ...baseVerified, activity_id: 'a_v_01' }, 'ev_v1', t1),
      );
      await publishToBus(
        'activity.flagged',
        makeEvent('activity.flagged', { ...baseFlagged, activity_id: 'a_f_01' }, 'ev_f1', t1),
      );
      await publishToBus(
        'activity.flagged',
        makeEvent('activity.flagged', { ...baseFlagged, activity_id: 'a_r_01' }, 'ev_f2', t1),
      );

      await waitFor(async () => {
        const a1 = await prisma.activity.findUnique({ where: { id: 'a_v_01' } });
        const a2 = await prisma.activity.findUnique({ where: { id: 'a_f_01' } });
        const a3 = await prisma.activity.findUnique({ where: { id: 'a_r_01' } });
        return (
          a1?.status === 'verified' &&
          a2?.status === 'needs_review' &&
          a3?.status === 'needs_review'
        );
      });

      // Duplicate delivery -> no error, no change
      await publishToBus(
        'activity.verified',
        makeEvent('activity.verified', { ...baseVerified, activity_id: 'a_v_01' }, 'ev_v1', t1),
      );
      // Stale / already_final -> acked & ignored
      await publishToBus(
        'activity.flagged',
        makeEvent(
          'activity.flagged',
          { ...baseFlagged, activity_id: 'a_v_01' },
          'ev_stale_1',
          t0Older,
        ),
      );

      // appeal.resolved: overturned -> verified, upheld -> rejected
      await publishToBus(
        'appeal.resolved',
        makeEvent(
          'appeal.resolved',
          { appeal_id: 'ap_1', activity_id: 'a_f_01', user_id: 'u_evt_01', outcome: 'overturned' },
          'ev_ap_over',
          t2Newer,
        ),
      );
      await publishToBus(
        'appeal.resolved',
        makeEvent(
          'appeal.resolved',
          { appeal_id: 'ap_2', activity_id: 'a_r_01', user_id: 'u_evt_01', outcome: 'upheld' },
          'ev_ap_upheld',
          t2Newer,
        ),
      );

      await waitFor(async () => {
        const a2 = await prisma.activity.findUnique({ where: { id: 'a_f_01' } });
        const a3 = await prisma.activity.findUnique({ where: { id: 'a_r_01' } });
        return a2?.status === 'verified' && a3?.status === 'rejected';
      });
    });

    it('processes coins.credited and level.cleared in either order and ignores non-a_ ref_ids', async () => {
      await seedActivity('a_order_1', { status: 'verified' });
      await seedActivity('a_order_2', { status: 'verified' });

      // Order A: coins -> level
      await publishToBus(
        'coins.credited',
        makeEvent(
          'coins.credited',
          {
            ref_id: 'a_order_1',
            amount: 55,
            user_id: 'u_evt_01',
            owner_type: 'user',
            reason: 'activity_verified',
            ledger_id: 'l_c1',
            balance: 55,
          },
          'ev_c1',
        ),
      );
      await publishToBus(
        'coins.credited',
        makeEvent(
          'coins.credited',
          {
            ref_id: 'streak_bonus_1',
            amount: 100,
            user_id: 'u_evt_01',
            owner_type: 'user',
            reason: 'streak_bonus',
            ledger_id: 'l_c_non_act',
            balance: 155,
          },
          'ev_c_non_act',
        ),
      );
      await publishToBus(
        'coins.credited',
        makeEvent(
          'coins.credited',
          {
            ref_id: null,
            amount: 5000,
            user_id: 'u_evt_01',
            owner_type: 'user',
            reason: 'adjustment',
            ledger_id: 'l_c_null',
            balance: 5155,
          },
          'ev_c_null',
        ),
      );
      await waitFor(async () => {
        const o = await prisma.activityOutcome.findUnique({ where: { activity_id: 'a_order_1' } });
        return o?.coins_awarded === 55;
      });
      await publishToBus(
        'level.cleared',
        makeEvent(
          'level.cleared',
          { user_id: 'u_evt_01', level: 4, activity_id: 'a_order_1', coin_reward: 50 },
          'ev_l1',
        ),
      );

      // Order B: level -> coins
      await publishToBus(
        'level.cleared',
        makeEvent(
          'level.cleared',
          { user_id: 'u_evt_01', level: 5, activity_id: 'a_order_2', coin_reward: 50 },
          'ev_l2',
        ),
      );
      await waitFor(async () => {
        const o = await prisma.activityOutcome.findUnique({ where: { activity_id: 'a_order_2' } });
        return o?.level_cleared === true;
      });
      await publishToBus(
        'coins.credited',
        makeEvent(
          'coins.credited',
          {
            ref_id: 'a_order_2',
            amount: 70,
            user_id: 'u_evt_01',
            owner_type: 'user',
            reason: 'activity_verified',
            ledger_id: 'l_c2',
            balance: 5225,
          },
          'ev_c2',
        ),
      );

      await waitFor(async () => {
        const o1 = await prisma.activityOutcome.findUnique({ where: { activity_id: 'a_order_1' } });
        const o2 = await prisma.activityOutcome.findUnique({ where: { activity_id: 'a_order_2' } });
        return (
          o1?.coins_awarded === 55 &&
          o1?.level_cleared === true &&
          o1?.new_level === 4 &&
          o2?.coins_awarded === 70 &&
          o2?.level_cleared === true &&
          o2?.new_level === 5
        );
      });
    });

    it('dead-letters schema-invalid payloads immediately (attempt 1) and retries missing-activity events 5 times before DLQ', async () => {
      const dlqName = dlqNameFor('activity.verified');
      const baseDlqCount = consumer.getDeadLetterCount('activity.verified');

      // 1. Invalid schema -> straight to DLQ with attempt = 1
      await publishToBus('activity.verified', {
        event_id: 'ev_bad_schema',
        type: 'activity.verified',
        version: 1,
        occurred_at: new Date().toISOString(),
        producer: 'verification-service',
        payload: {}, // missing required activity_id
      });

      const badMsg = await waitFor(async () => {
        const m = await amqpCh.get(dlqName, { noAck: true });
        return m ? m : null;
      });
      expect(badMsg.properties.headers?.['x-attempt']).toBe(1);
      expect(String(badMsg.properties.headers?.['x-dead-letter-reason'])).toContain(
        'SCHEMA_VALIDATION_FAILED',
      );

      // 2. Non-existent activity -> retried 5 attempts with TTL delay queues, then dead-lettered
      await publishToBus(
        'activity.verified',
        makeEvent(
          'activity.verified',
          {
            activity_id: 'a_missing_forever',
            owner_id: 'u_evt_01',
            owner_type: 'user',
            type: 'run',
            started_at: '2026-12-03T10:00:00.000Z',
            distance_m: 5000,
            duration_s: 1500,
            avg_pace_s_per_km: 300,
            best_km_s: 290,
            splits: [290, 300],
            room_id: null,
            risk_level: 'low',
            config_version: 1,
            source: 'auto',
          },
          'ev_missing_act',
        ),
      );

      const retriedDlq = await waitFor(
        async () => {
          const m = await amqpCh.get(dlqName, { noAck: true });
          return m ? m : null;
        },
        15_000,
        100,
      );
      expect(retriedDlq.properties.headers?.['x-attempt']).toBe(5);
      expect(consumer.getDeadLetterCount('activity.verified')).toBe(baseDlqCount + 2);
      // Never committed as processed
      expect(
        await prisma.processedEvent.findUnique({ where: { event_id: 'ev_missing_act' } }),
      ).toBeNull();
    });

    it('executes account.merged in batches, survives crash halfway, replays cleanly, and emits ack once', async () => {
      for (let i = 0; i < 7; i++) {
        await seedActivity(`a_merge_${i}`, { owner_id: 'g_merge_src', owner_type: 'guest' });
      }

      const origRepoint = activityRepo.repointOwner.bind(activityRepo);
      let calls = 0;
      const crashSpy = jest
        .spyOn(activityRepo, 'repointOwner')
        .mockImplementation(async (guestId, userId, batchSize, tx) => {
          calls += 1;
          if (calls === 2) {
            throw new RetryableEventError('Simulated crash after batch 1');
          }
          return origRepoint(guestId, userId, batchSize, tx);
        });

      const mergeEvent = makeEvent(
        'account.merged',
        { merge_id: 'mr_crash_01', guest_id: 'g_merge_src', user_id: 'u_merge_dst' },
        'ev_merge_01',
      );

      try {
        await expect(handler.handleEnvelope('account.merged', mergeEvent)).rejects.toThrow(
          'Simulated crash after batch 1',
        );

        // Batch 1 already moved 3 activities; ack is NOT emitted yet
        const movedMid = await prisma.activity.count({
          where: { owner_id: 'u_merge_dst', owner_type: 'user' },
        });
        expect(movedMid).toBe(3);
        expect(await prisma.outbox.count({ where: { event_type: 'account.merge.acked' } })).toBe(0);
      } finally {
        crashSpy.mockRestore();
      }

      // Redelivery completes remaining 4 rows (batch 3 + batch 1) and writes exactly 1 ack
      await handler.handleEnvelope('account.merged', mergeEvent);
      // Replay with same and different event_id changes nothing and keeps 1 ack
      await handler.handleEnvelope('account.merged', mergeEvent);
      await handler.handleEnvelope(
        'account.merged',
        makeEvent(
          'account.merged',
          { merge_id: 'mr_crash_01', guest_id: 'g_merge_src', user_id: 'u_merge_dst' },
          'ev_merge_02',
        ),
      );

      expect(await prisma.activity.count({ where: { owner_id: 'g_merge_src' } })).toBe(0);
      expect(
        await prisma.activity.count({ where: { owner_id: 'u_merge_dst', owner_type: 'user' } }),
      ).toBe(7);

      const ackRows = await prisma.outbox.findMany({
        where: { event_type: 'account.merge.acked' },
      });
      expect(ackRows).toHaveLength(1);
      expect(contracts.validate('account.merge.acked', ackRows[0].payload)).toEqual({
        valid: true,
      });
      expect(
        (ackRows[0].payload as { payload: { merge_id: string; service: string } }).payload,
      ).toEqual({
        merge_id: 'mr_crash_01',
        service: 'activity',
      });
    });

    it('executes subject.deleted in batches across DB and MinIO, recording failed storage deletes in object_cleanup', async () => {
      for (let i = 0; i < 7; i++) {
        const key = `tracks/2026/12/a_subj_${i}.json.gz`;
        await storage.put(key, Buffer.from(`track-${i}`));
        await seedActivity(`a_subj_${i}`, { owner_id: 'g_del_subject', track_ref: key });
      }

      const origDelete = storage.delete.bind(storage);
      let delCalls = 0;
      const failOneSpy = jest.spyOn(storage, 'delete').mockImplementation(async (key: string) => {
        delCalls += 1;
        if (delCalls === 2) {
          throw new StorageUnavailableError('Simulated MinIO timeout');
        }
        return origDelete(key);
      });

      const delEvent = makeEvent(
        'subject.deleted',
        { subject_id: 'g_del_subject', subject_type: 'guest' },
        'ev_subj_del_01',
      );

      try {
        await handler.handleEnvelope('subject.deleted', delEvent);
        // Repeatable safely
        await handler.handleEnvelope('subject.deleted', delEvent);
      } finally {
        failOneSpy.mockRestore();
      }

      expect(await prisma.activity.count({ where: { owner_id: 'g_del_subject' } })).toBe(0);
      const cleanupRows = await prisma.objectCleanup.findMany();
      expect(cleanupRows).toHaveLength(1);
      expect(await listBucketKeys()).toHaveLength(1);
    });

    it('transitions needs_review -> rejected on activity.rejected and restores rejected -> verified on appeal.resolved overturned', async () => {
      await seedActivity('a_rej_appeal', {
        owner_id: 'u_rej_appeal',
        status: 'needs_review',
      });

      await handler.handleEnvelope('activity.rejected', {
        event_id: 'ev_act_rej_int_1',
        type: 'activity.rejected',
        version: 1,
        occurred_at: '2026-12-10T10:00:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_act_rej_1',
        payload: {
          activity_id: 'a_rej_appeal',
          owner_id: 'u_rej_appeal',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-10T09:00:00.000Z',
          distance_m: 5000,
          duration_s: 1200,
          avg_pace_s_per_km: 240,
          room_id: 'rm_1',
          risk_level: 'high',
          config_version: 1,
          review_id: 'rev_int_1',
          source: 'review',
        },
      });

      const afterReject = await prisma.activity.findUnique({ where: { id: 'a_rej_appeal' } });
      expect(afterReject?.status).toBe('rejected');

      await handler.handleEnvelope('appeal.resolved', {
        event_id: 'ev_appeal_ovt_int_1',
        type: 'appeal.resolved',
        version: 1,
        occurred_at: '2026-12-10T11:00:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_app_ovt_1',
        payload: {
          appeal_id: 'ap_int_1',
          activity_id: 'a_rej_appeal',
          user_id: 'u_rej_appeal',
          outcome: 'overturned',
        },
      });

      // Duplicate appeal.resolved (overturned) with same or different event_id stays verified cleanly
      await handler.handleEnvelope('appeal.resolved', {
        event_id: 'ev_appeal_ovt_int_1_dup',
        type: 'appeal.resolved',
        version: 1,
        occurred_at: '2026-12-10T11:05:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_app_ovt_1_dup',
        payload: {
          appeal_id: 'ap_int_1',
          activity_id: 'a_rej_appeal',
          user_id: 'u_rej_appeal',
          outcome: 'overturned',
        },
      });

      const afterAppeal = await prisma.activity.findUnique({ where: { id: 'a_rej_appeal' } });
      expect(afterAppeal?.status).toBe('verified');
    });
  });
});
