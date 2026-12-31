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
import { MS_PER_DAY } from '../src/domain';
import type { EventConsumerService } from '../src/modules/events/event-consumer.service';
import type { OutboxRelayService } from '../src/modules/events/outbox-relay.service';
import type { SubjectPurgeService } from '../src/modules/events/subject-purge.service';
import type { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(180_000);

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await condition()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('Subscription Events Integration (PostgreSQL + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let app: INestApplication;
  let prisma: PrismaService;
  let outboxRelay: OutboxRelayService;
  let eventConsumer: EventConsumerService;
  let purgeService: SubjectPurgeService;

  const originalEnv = { ...process.env };

  beforeAll(async () => {
    console.log('[events.integration] Starting Postgres and RabbitMQ containers...');
    [pgContainer, rmqContainer] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine')
        .withStartupTimeout(120_000)
        .start()
        .then((c) => {
          console.log('[events.integration] PostgreSQL container started');
          return c;
        }),
      new RabbitMQContainer('rabbitmq:3.13-management-alpine')
        .withStartupTimeout(120_000)
        .start()
        .then((c) => {
          console.log('[events.integration] RabbitMQ container started');
          return c;
        }),
    ]);

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    console.log('[events.integration] Running Prisma migrate deploy...');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '20';
    process.env.RABBITMQ_URL = rmqContainer.getAmqpUrl();
    process.env.IDENTITY_JWKS_URL = 'http://localhost:3001/.well-known/jwks.json';
    process.env.INTERNAL_API_TOKEN = 'integration-internal-token-123456';
    process.env.WEBHOOK_SECRET = 'integration-webhook-secret-123456';
    process.env.STORE_MODE = 'fake';
    delete process.env.DISABLE_RABBITMQ;

    console.log('[events.integration] Loading and initializing NestJS AppModule...');
    const { AppModule } = await import('../src/app.module');
    const { PrismaService: PrismaSvc } = await import('../src/prisma/prisma.service');
    const { OutboxRelayService: RelaySvc } =
      await import('../src/modules/events/outbox-relay.service');
    const { EventConsumerService: ConsumerSvc } =
      await import('../src/modules/events/event-consumer.service');
    const { SubjectPurgeService: PurgeSvc } =
      await import('../src/modules/events/subject-purge.service');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    await app.init();

    prisma = moduleRef.get(PrismaSvc);
    outboxRelay = moduleRef.get(RelaySvc);
    eventConsumer = moduleRef.get(ConsumerSvc);
    purgeService = moduleRef.get(PurgeSvc);

    console.log('[events.integration] Ensuring OutboxRelay and EventConsumer connected...');
    await outboxRelay.ensureConnected();
    await eventConsumer.connectAndConsume();
    console.log('[events.integration] Setup complete');
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (rmqContainer) {
      await rmqContainer.stop();
    }
    if (pgContainer) {
      await pgContainer.stop();
    }
    process.env = originalEnv;
  });

  it('publishes outbox premium.changed and consumes subject.deleted idempotently (purge twice)', async () => {
    const conn = await amqp.connect(rmqContainer.getAmqpUrl());
    conn.on('error', () => undefined);
    const ch = await conn.createChannel();
    ch.on('error', () => undefined);
    await ch.assertExchange('chalobhaage.events', 'topic', { durable: true });

    await prisma.subscription.create({
      data: {
        id: 'sub_del_1',
        user_id: 'u_del',
        store: 'google',
        product_id: 'pro',
        original_txn_id: 'txn_del_1',
        status: 'active',
        current_period_end: new Date(Date.now() + 10 * MS_PER_DAY),
        auto_renew: true,
      },
    });
    await prisma.receipt.create({
      data: {
        id: 'rcp_del_1',
        subscription_id: 'sub_del_1',
        user_id: 'u_del',
        store: 'google',
        product_id: 'pro',
        original_txn_id: 'txn_del_1',
        raw: { test: true },
      },
    });
    await prisma.userPremium.create({
      data: {
        user_id: 'u_del',
        premium: true,
        premium_until: new Date(Date.now() + 10 * MS_PER_DAY),
      },
    });

    const eventPayload = {
      event_id: 'ev_sub_del_1',
      type: 'subject.deleted',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'identity-service',
      trace_id: 'tr_del_1',
      payload: {
        subject_id: 'u_del',
        subject_type: 'user',
      },
    };

    ch.publish('chalobhaage.events', 'subject.deleted', Buffer.from(JSON.stringify(eventPayload)));
    ch.publish('chalobhaage.events', 'subject.deleted', Buffer.from(JSON.stringify(eventPayload)));

    await waitFor(async () => {
      const processed = await prisma.processedEvent.findUnique({
        where: { event_id: 'ev_sub_del_1' },
      });
      return processed !== null;
    });

    expect(await prisma.subscription.count({ where: { user_id: 'u_del' } })).toBe(0);
    expect(await prisma.receipt.count({ where: { user_id: 'u_del' } })).toBe(0);
    expect(await prisma.userPremium.count({ where: { user_id: 'u_del' } })).toBe(0);

    // Bind a probe queue to verify OutboxRelayService publishes premium.changed to RabbitMQ
    const probeQueue = await ch.assertQueue('', { exclusive: true });
    await ch.bindQueue(probeQueue.queue, 'chalobhaage.events', 'premium.changed');
    const receivedMessages: Array<Record<string, unknown>> = [];
    await ch.consume(
      probeQueue.queue,
      (msg) => {
        if (msg) {
          receivedMessages.push(
            JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>,
          );
          ch.ack(msg);
        }
      },
      { noAck: false },
    );

    const outboxEnvelope = {
      event_id: 'ev_prem_1',
      type: 'premium.changed',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'subscription-service',
      trace_id: 'tr_prem_1',
      payload: {
        user_id: 'u_del',
        premium: true,
        premium_until: new Date(Date.now() + 10 * MS_PER_DAY).toISOString(),
      },
    };
    await prisma.outbox.create({
      data: {
        id: 'ev_prem_1',
        topic: 'premium.changed',
        payload: outboxEnvelope,
      },
    });
    const flushed = await outboxRelay.flushBatch();
    expect(flushed).toBeGreaterThanOrEqual(1);
    await waitFor(async () => receivedMessages.length >= 1);
    expect(receivedMessages[0]).toMatchObject({ event_id: 'ev_prem_1', type: 'premium.changed' });

    const outboxRow = await prisma.outbox.findUniqueOrThrow({ where: { id: 'ev_prem_1' } });
    expect(outboxRow.published_at).not.toBeNull();

    // Second explicit purge call is safe and deletes 0 rows
    const secondPurge = await purgeService.purgeSubjectInBatches('u_del', 100);
    expect(secondPurge).toEqual({
      receiptsDeleted: 0,
      subscriptionsDeleted: 0,
      idempotencyKeysDeleted: 0,
      userPremiumDeleted: 0,
    });

    await ch.close();
    await conn.close();
  });
});
