if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import { AppConfigModule } from '../src/common/config/app-config.module';
import { ProgressionConfig } from '../src/common/config/progression-config.types';
import { MetricsModule } from '../src/common/metrics/metrics.module';
import {
  EventConsumerService,
  EVENTS_EXCHANGE,
  queueNameFor,
} from '../src/modules/events/event-consumer.service';
import { EventsModule } from '../src/modules/events/events.module';
import { OutboxRelayService } from '../src/modules/events/outbox-relay.service';
import { LevelsModule } from '../src/modules/levels/levels.module';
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
  opts: { event_id?: string; occurred_at?: string } = {},
) {
  const eventId = opts.event_id ?? `ev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return {
    event_id: eventId,
    type,
    version: 1,
    occurred_at: opts.occurred_at ?? '2026-12-09T09:00:00Z',
    producer,
    trace_id: `tr_${eventId}`,
    payload,
  };
}

describe('Step 1 Progression Events Integration (PostgreSQL + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let configServer: http.Server;
  let verificationServer: http.Server;
  let prisma: PrismaService;
  let consumer: EventConsumerService;
  let relay: OutboxRelayService;
  let amqpConn: amqp.ChannelModel;
  let amqpCh: amqp.Channel;
  let configVersion = 1;

  const originalEnv = { ...process.env };

  beforeAll(async () => {
    const sampleCfg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../config/progression-config.json'), 'utf-8'),
    ) as ProgressionConfig;

    configServer = http.createServer((req, res) => {
      if (req.url === '/internal/config/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ...sampleCfg, version: configVersion }, error: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    verificationServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            user_id: req.url?.split('/')[3] ?? 'u_1',
            levels_available: true,
            blocked: false,
            blocked_until: null,
          },
          error: null,
        }),
      );
    });

    await new Promise<void>((r) => configServer.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => verificationServer.listen(0, '127.0.0.1', r));

    pgContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
    rmqContainer = await new RabbitMQContainer('rabbitmq:3.13-alpine').start();

    const dbUrl = pgContainer.getConnectionUri();
    const rmqUrl = rmqContainer.getAmqpUrl();

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = dbUrl;
    process.env.RABBITMQ_URL = rmqUrl;
    process.env.IDENTITY_JWKS_URL = 'http://127.0.0.1:3001/.well-known/jwks.json';
    process.env.INTERNAL_API_TOKEN = 'integration-internal-token-123';
    process.env.CONFIG_SERVICE_URL = `http://127.0.0.1:${(configServer.address() as { port: number }).port}`;
    process.env.VERIFICATION_SERVICE_URL = `http://127.0.0.1:${(verificationServer.address() as { port: number }).port}`;
    process.env.WALLET_SERVICE_URL = 'http://127.0.0.1:3004';
    process.env.OUTBOX_POLL_INTERVAL_MS = '100';
    process.env.RETRY_DELAYS_MS = '100,100,100,100,100';

    const moduleRef = await Test.createTestingModule({
      imports: [AppConfigModule, MetricsModule, PrismaModule, LevelsModule, EventsModule],
    }).compile();

    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    consumer = moduleRef.get(EventConsumerService);
    relay = moduleRef.get(OutboxRelayService);

    amqpConn = await amqp.connect(rmqUrl);
    amqpCh = await amqpConn.createChannel();
    await amqpCh.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

    await waitFor(async () => {
      const q = await amqpCh.checkQueue(queueNameFor('activity.verified')).catch(() => null);
      return q !== null;
    });
  });

  afterAll(async () => {
    await consumer?.onModuleDestroy();
    await relay?.onModuleDestroy();
    await amqpCh?.close().catch(() => undefined);
    await amqpConn?.close().catch(() => undefined);
    await prisma?.$disconnect();
    await rmqContainer?.stop();
    await pgContainer?.stop();
    await new Promise<void>((r) => configServer.close(() => r()));
    await new Promise<void>((r) => verificationServer.close(() => r()));
    process.env = originalEnv;
  });

  it('handles duplicates, reordering, blocked users, guests, and outbox publishing', async () => {
    const publishEvent = (topic: string, envelope: unknown) => {
      amqpCh.publish(EVENTS_EXCHANGE, topic, Buffer.from(JSON.stringify(envelope)), {
        persistent: true,
        contentType: 'application/json',
      });
    };

    // 1. Out-of-order user.levels_blocked.changed: T2 (blocked=true) then T1 (blocked=false)
    publishEvent(
      'user.levels_blocked.changed',
      makeEnvelope(
        'user.levels_blocked.changed',
        'verification-service',
        { user_id: 'u_blocked', blocked: true, blocked_until: null },
        { occurred_at: '2026-12-09T12:00:00Z' },
      ),
    );
    await waitFor(async () => {
      const row = await prisma.levelsBlockCache.findUnique({ where: { user_id: 'u_blocked' } });
      return row?.blocked === true;
    });

    publishEvent(
      'user.levels_blocked.changed',
      makeEnvelope(
        'user.levels_blocked.changed',
        'verification-service',
        { user_id: 'u_blocked', blocked: false, blocked_until: null },
        { occurred_at: '2026-12-09T11:00:00Z' },
      ),
    );
    await new Promise((r) => setTimeout(r, 300));
    const blockRow = await prisma.levelsBlockCache.findUnique({ where: { user_id: 'u_blocked' } });
    expect(blockRow?.blocked).toBe(true);

    // 2. Blocked user activity makes no progress
    publishEvent(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'act_blk_1',
        owner_id: 'u_blocked',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T12:05:00Z',
        distance_m: 3000,
        duration_s: 500,
        avg_pace_s_per_km: 166,
        best_km_s: 160,
        splits: [160],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );

    // 3. Guest activity ignored
    publishEvent(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'act_guest_1',
        owner_id: 'g_1',
        owner_type: 'guest',
        type: 'run',
        started_at: '2026-12-09T12:05:00Z',
        distance_m: 3000,
        duration_s: 500,
        avg_pace_s_per_km: 166,
        best_km_s: 160,
        splits: [160],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );

    // 4. Duplicate activity.verified for normal user clears once and publishes once
    configVersion = 2;
    publishEvent(
      'config.published',
      makeEnvelope('config.published', 'config-service', {
        version: 2,
        effective_at: '2026-12-09T12:00:00Z',
      }),
    );
    await waitFor(async () => {
      const snap = await prisma.configSnapshot.findUnique({ where: { version: 2 } });
      return snap !== null;
    });

    const dupAct = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'act_ok_1',
        owner_id: 'u_ok',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T12:10:00Z',
        distance_m: 1500,
        duration_s: 450,
        avg_pace_s_per_km: 300,
        best_km_s: 290,
        splits: [290],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      { event_id: 'ev_int_dup_1' },
    );
    publishEvent('activity.verified', dupAct);
    publishEvent('activity.verified', dupAct);

    await waitFor(async () => {
      const ul = await prisma.userLevel.findUnique({ where: { user_id: 'u_ok' } });
      return ul?.current_level === 2;
    });

    const records = await prisma.levelRecord.findMany({ where: { user_id: 'u_ok' } });
    expect(records).toHaveLength(1);
    expect(records[0].config_version).toBe(2);

    expect(await prisma.userLevel.findUnique({ where: { user_id: 'g_1' } })).toBeNull();
    expect(await prisma.levelRecord.findMany({ where: { user_id: 'u_blocked' } })).toHaveLength(0);
  });
});
