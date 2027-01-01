if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import { RedisContainer, StartedRedisContainer } from '@testcontainers/redis';
import * as amqp from 'amqplib';
import * as jose from 'jose';
import * as request from 'supertest';
import { configureApp } from '../src/app.setup';
import { ErrorCode } from '../src/common/errors/error-codes';
import type { ContractValidatorService } from '../src/modules/events/contract-validator.service';
import type { EventConsumerService } from '../src/modules/events/event-consumer.service';
import { OUTBOX_EXCHANGE } from '../src/modules/events/outbox-relay.service';
import type { SubjectPurgeService } from '../src/modules/events/subject-purge.service';
import type { RoomJobsService } from '../src/modules/jobs/room-jobs.service';
import type { RoomsService } from '../src/modules/rooms/rooms.service';
import { RoomWsAdapter } from '../src/modules/ws/room-ws.adapter';
import type { PrismaService } from '../src/prisma/prisma.service';
import { RedisService, roomProgressKey, roomStateKey } from '../src/redis/redis.service';

jest.setTimeout(300_000);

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

describe('Rooms Finish, Results, Rematch, Events & Purge Integration (Postgres + Redis + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let redisContainer: StartedRedisContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let jwksServer: http.Server;
  let app: INestApplication;
  let prisma: PrismaService;
  let redisService: RedisService;
  let roomsService: RoomsService;
  let jobsService: RoomJobsService;
  let subjectPurge: SubjectPurgeService;
  let contractValidator: ContractValidatorService;
  let privateKey: jose.KeyLike;
  let rmqUrl: string;

  const originalEnv = { ...process.env };
  const internalToken = 'step3-internal-token-123456';

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-step3-key-1' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    console.log('[step3-integration] Generating RS256 keypair and starting JWKS stub...');
    const keyPair = await jose.generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const jwk = await jose.exportJWK(keyPair.publicKey);
    const jwksJson = JSON.stringify({
      keys: [{ ...jwk, kid: 'test-step3-key-1', use: 'sig', alg: 'RS256' }],
    });

    jwksServer = http.createServer((req, res) => {
      if (req.url === '/.well-known/jwks.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(jwksJson);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const jwksAddr = jwksServer.address() as { port: number };
    const jwksUrl = `http://127.0.0.1:${jwksAddr.port}/.well-known/jwks.json`;

    console.log('[step3-integration] Starting PostgreSQL, Redis, and RabbitMQ containers...');
    [pgContainer, redisContainer, rmqContainer] = await Promise.all([
      (async () => {
        console.log('[step3-integration] Starting Postgres (postgres:16-alpine)...');
        const c = await new PostgreSqlContainer('postgres:16-alpine')
          .withStartupTimeout(120_000)
          .start();
        console.log('[step3-integration] Postgres started.');
        return c;
      })(),
      (async () => {
        console.log('[step3-integration] Starting Redis (redis:7-alpine)...');
        const c = await new RedisContainer('redis:7-alpine').withStartupTimeout(120_000).start();
        console.log('[step3-integration] Redis started.');
        return c;
      })(),
      (async () => {
        console.log('[step3-integration] Starting RabbitMQ (rabbitmq:3-management-alpine)...');
        const c = await new RabbitMQContainer('rabbitmq:3-management-alpine')
          .withStartupTimeout(240_000)
          .start();
        console.log('[step3-integration] RabbitMQ started.');
        return c;
      })(),
    ]);

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    const redisUrl = redisContainer.getConnectionUrl();
    rmqUrl = rmqContainer.getAmqpUrl();
    console.log('[step3-integration] Containers started (Postgres, Redis, RabbitMQ).');

    console.log('[step3-integration] Applying Prisma migrations...');
    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.NODE_ENV = 'test';
    delete process.env.DISABLE_RABBITMQ;
    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '25';
    process.env.REDIS_URL = redisUrl;
    process.env.RABBITMQ_URL = rmqUrl;
    process.env.IDENTITY_JWKS_URL = jwksUrl;
    process.env.IDENTITY_URL = 'http://127.0.0.1:1';
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.PUBLIC_BASE_URL = 'https://chalobhaage.test';
    process.env.ROOM_NOTICE_VERSION = '1';
    process.env.TIE_WINDOW_M = '10';
    process.env.ROOM_RETENTION_DAYS = '30';
    process.env.OUTBOX_POLL_INTERVAL_MS = '100';
    process.env.RETRY_DELAYS_MS = '50,50,50,50,50';

    console.log('[step3-integration] Booting NestJS AppModule...');
    const { AppModule } = await import('../src/app.module');
    const { PrismaService: PrismaServiceClass } = await import('../src/prisma/prisma.service');
    const { ContractValidatorService: ValidatorClass } =
      await import('../src/modules/events/contract-validator.service');
    const { EventConsumerService: ConsumerClass } =
      await import('../src/modules/events/event-consumer.service');
    const { SubjectPurgeService: PurgeClass } =
      await import('../src/modules/events/subject-purge.service');
    const { RoomJobsService: JobsClass } = await import('../src/modules/jobs/room-jobs.service');
    const { RoomsService: RoomsClass } = await import('../src/modules/rooms/rooms.service');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    app.useWebSocketAdapter(new RoomWsAdapter(app));
    await app.init();

    prisma = app.get(PrismaServiceClass);
    redisService = app.get(RedisService);
    roomsService = app.get(RoomsClass);
    jobsService = app.get(JobsClass);
    subjectPurge = app.get(PurgeClass);
    contractValidator = app.get(ValidatorClass);

    const consumer = app.get(ConsumerClass) as EventConsumerService;
    await consumer.connectAndConsume();
    console.log('[step3-integration] Test environment ready.');
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer?.close(() => resolve()));
    await rmqContainer?.stop();
    await redisContainer?.stop();
    await pgContainer?.stop();
    process.env = originalEnv;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "results", "members", "rooms", "outbox", "processed_events" RESTART IDENTITY CASCADE`,
    );
    await redisService.getClient().flushdb();
  });

  it('uses server-observed finish time ignoring client duration, ranks distance race, writes race.finished atomically, and publishes valid event', async () => {
    const conn = await amqp.connect(rmqUrl);
    const ch = await conn.createChannel();
    await ch.assertExchange(OUTBOX_EXCHANGE, 'topic', { durable: true });
    const spyQueue = await ch.assertQueue('', { exclusive: true });
    await ch.bindQueue(spyQueue.queue, OUTBOX_EXCHANGE, 'race.finished');

    try {
      const hostJwt = await signJwt('u_fin_host', 'user');
      const runnerJwt = await signJwt('u_fin_runner', 'user');
      const outsiderJwt = await signJwt('u_fin_outsider', 'user');

      const createRes = await request(app.getHttpServer())
        .post('/v1/rooms')
        .set('Authorization', `Bearer ${hostJwt}`)
        .send({ mode: 'distance', target_value: 1000, slots: 2, host_name: 'HostRunner' })
        .expect(201);
      const { room_id: roomId, code, member_id: hostMemberId } = createRes.body.data;

      const joinRes = await request(app.getHttpServer())
        .post(`/v1/rooms/${code}/join`)
        .set('Authorization', `Bearer ${runnerJwt}`)
        .send({ name: 'SecondRunner', accepted_notice_version: '1' })
        .expect(200);
      const runnerMemberId = joinRes.body.data.member_id;

      await request(app.getHttpServer())
        .post(`/v1/rooms/${roomId}/start`)
        .set('Authorization', `Bearer ${hostJwt}`)
        .expect(200);

      // Set go_at 25s in the past
      const goAt = new Date(Date.now() - 25_000);
      await prisma.room.update({
        where: { id: roomId },
        data: { status: 'live', go_at: goAt },
      });

      // Results return pending while race is active and 403 Forbidden for outsiders
      const outsiderRes = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${outsiderJwt}`)
        .expect(403);
      expect(outsiderRes.body.error.code).toBe(ErrorCode.FORBIDDEN);
      const pendingRes = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${hostJwt}`)
        .expect(200);
      expect(pendingRes.body.data.status).toBe('pending');
      expect(pendingRes.body.data.still_running).toBe(2);

      // Host finishes with fake duration_s: 1 -> server must observe ~25s from go_at!
      const finishHost = await request(app.getHttpServer())
        .post(`/v1/rooms/${roomId}/finish`)
        .set('Authorization', `Bearer ${hostJwt}`)
        .send({ activity_id: 'act_host_1', distance_m: 1000, duration_s: 1 })
        .expect(200);
      expect(finishHost.body.data.finish_s).toBeGreaterThanOrEqual(24);
      expect(finishHost.body.data.finish_s).toBeLessThanOrEqual(28);
      expect(finishHost.body.data.room_status).toBe('live');

      // Runner finishes >= 1.1s later -> distinct rank 2 (award: null)
      await new Promise((r) => setTimeout(r, 1100));
      const finishRunner = await request(app.getHttpServer())
        .post(`/v1/rooms/${roomId}/finish`)
        .set('Authorization', `Bearer ${runnerJwt}`)
        .send({ activity_id: 'act_runner_1', distance_m: 1000, duration_s: 5 })
        .expect(200);
      expect(finishRunner.body.data.room_status).toBe('finished');

      // Results visible to members, 403 Forbidden to outsiders
      await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${outsiderJwt}`)
        .expect(403);

      const resultsRes = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${hostJwt}`)
        .expect(200);
      expect(resultsRes.body.data.results).toHaveLength(2);
      expect(resultsRes.body.data.results[0]).toMatchObject({
        member_id: hostMemberId,
        rank: 1,
        tied: false,
        name: 'HostRunner',
        award: 'WINNER',
        left: false,
      });
      expect(resultsRes.body.data.results[1]).toMatchObject({
        member_id: runnerMemberId,
        rank: 2,
        tied: false,
        award: null,
      });

      // Internal results endpoint for share-service requires X-Internal-Token
      await request(app.getHttpServer()).get(`/internal/rooms/${roomId}/results`).expect(401);
      const internalRes = await request(app.getHttpServer())
        .get(`/internal/rooms/${roomId}/results`)
        .set('X-Internal-Token', internalToken)
        .expect(200);
      expect(internalRes.body.data.results[0]).toMatchObject({
        member_id: hostMemberId,
        subject_id: 'u_fin_host',
        name: 'HostRunner',
        rank: 1,
      });

      // Redis TTL set to ~24h after finish
      const ttl = await redisService.getClient().ttl(roomStateKey(roomId));
      expect(ttl).toBeGreaterThan(86_000);
      expect(ttl).toBeLessThanOrEqual(86_400);

      // Outbox race.finished published and validates against contract schema
      let publishedMsg: Record<string, unknown> | null = null;
      await waitFor(async () => {
        const msg = await ch.get(spyQueue.queue, { noAck: true });
        if (!msg) return false;
        publishedMsg = JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>;
        return true;
      });
      expect(publishedMsg).not.toBeNull();
      expect(contractValidator.validate('race.finished', publishedMsg)).toEqual({ valid: true });
    } finally {
      await ch.close().catch(() => undefined);
      await conn.close().catch(() => undefined);
    }
  });

  it('finishes room when all remaining members finished or left and supports host-only rematch', async () => {
    const hostJwt = await signJwt('u_rm_host', 'user');
    const leaverJwt = await signJwt('u_rm_leaver', 'user');

    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 2000, slots: 2, host_name: 'Host' })
      .expect(201);
    const { room_id: roomId, code } = createRes.body.data;

    await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${leaverJwt}`)
      .send({ name: 'Leaver', accepted_notice_version: '1' })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);

    // Rematch rejected before finish
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/rematch`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(409);

    const goAt = new Date(Date.now() - 15_000);
    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: goAt },
    });

    // Host finishes first
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ activity_id: 'act_h1', distance_m: 2000, duration_s: 15 })
      .expect(200);

    // Leaver leaves -> room automatically finishes!
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/leave`)
      .set('Authorization', `Bearer ${leaverJwt}`)
      .expect(200);

    const resultsRes = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);
    expect(resultsRes.body.data.results[0]).toMatchObject({
      rank: 1,
      left: false,
      award: 'WINNER',
    });
    expect(resultsRes.body.data.results[1]).toMatchObject({ rank: 2, left: true, award: null });

    const outboxRows = await prisma.outbox.findMany({ where: { topic: 'race.finished' } });
    const rmOutbox = outboxRows.find(
      (ev) =>
        ((ev.payload as Record<string, unknown>)['payload'] as Record<string, unknown>)[
          'room_id'
        ] === roomId,
    );
    expect(rmOutbox).toBeDefined();
    const emittedSubjects = (
      ((rmOutbox!.payload as Record<string, unknown>)['payload'] as Record<string, unknown>)[
        'results'
      ] as Array<{ subject_id: string }>
    ).map((r) => r.subject_id);
    expect(emittedSubjects).toEqual(['u_rm_host']);

    // Non-host cannot rematch
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/rematch`)
      .set('Authorization', `Bearer ${leaverJwt}`)
      .expect(403);

    // Host creates rematch with same mode/target/slots and new code/link
    const rematchRes = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/rematch`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(201);
    expect(rematchRes.body.data.room_id).not.toBe(roomId);
    expect(rematchRes.body.data.code).not.toBe(code);
    expect(rematchRes.body.data.link).toBe(
      `https://chalobhaage.test/r/${rematchRes.body.data.code}`,
    );
    expect(rematchRes.body.data.mode).toBe('distance');
    expect(rematchRes.body.data.target_value).toBe(2000);
    expect(rematchRes.body.data.slots).toBe(2);
  });

  it('ends timed race at go_at + target_value with tie_window_m ranking', async () => {
    const u1Jwt = await signJwt('u_timed_1', 'user');
    const u2Jwt = await signJwt('u_timed_2', 'user');
    const u3Jwt = await signJwt('u_timed_3', 'user');

    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${u1Jwt}`)
      .send({ mode: 'timed', target_value: 300, slots: 3, host_name: 'RunnerA' })
      .expect(201);
    const { room_id: roomId, code, member_id: m1 } = createRes.body.data;

    const j2 = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${u2Jwt}`)
      .send({ name: 'RunnerB', accepted_notice_version: '1' })
      .expect(200);
    const m2 = j2.body.data.member_id;

    const j3 = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${u3Jwt}`)
      .send({ name: 'RunnerC', accepted_notice_version: '1' })
      .expect(200);
    const m3 = j3.body.data.member_id;

    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${u1Jwt}`)
      .expect(200);

    // Populate Redis distances: m1=2000, m2=1994 (within 10m -> tied rank 1!), m3=1980 (rank 3)
    await redisService.getClient().hset(
      roomProgressKey(roomId),
      m1,
      JSON.stringify({
        distance_m: 2000,
        updated_at_ms: Date.now(),
        finish_s: null,
        rejected_jumps: 0,
      }),
      m2,
      JSON.stringify({
        distance_m: 1994,
        updated_at_ms: Date.now(),
        finish_s: null,
        rejected_jumps: 0,
      }),
      m3,
      JSON.stringify({
        distance_m: 1980,
        updated_at_ms: Date.now(),
        finish_s: null,
        rejected_jumps: 0,
      }),
    );

    // Move go_at to 305s ago (past go_at + 300s) -> reading results derives finish & ranks!
    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: new Date(Date.now() - 305_000) },
    });

    const resultsRes = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${u1Jwt}`)
      .expect(200);
    const results = resultsRes.body.data.results;
    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({ rank: 1, tied: true, award: 'WINNER' });
    expect(results[1]).toMatchObject({ rank: 1, tied: true, award: 'WINNER' });
    expect(results[2]).toMatchObject({ member_id: m3, rank: 3, tied: false, award: null });
  });

  it('consumes subject.deleted idempotently (purge twice) and runs daily 30-day room purge job', async () => {
    const u1Jwt = await signJwt('u_del_1', 'user');
    const u2Jwt = await signJwt('u_del_2', 'user');

    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${u1Jwt}`)
      .send({ mode: 'distance', target_value: 1000, slots: 2, host_name: 'Alice' })
      .expect(201);
    const { room_id: roomId, code } = createRes.body.data;

    await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${u2Jwt}`)
      .send({ name: 'Bob', accepted_notice_version: '1' })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${u1Jwt}`)
      .expect(200);
    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: new Date(Date.now() - 10_000) },
    });
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${u1Jwt}`)
      .send({ activity_id: 'act_del_1', distance_m: 1000, duration_s: 10 })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${u2Jwt}`)
      .send({ activity_id: 'act_del_2', distance_m: 1000, duration_s: 12 })
      .expect(200);

    // Publish subject.deleted for u_del_1 over RabbitMQ
    const conn = await amqp.connect(rmqUrl);
    const ch = await conn.createConfirmChannel();
    await ch.assertExchange(OUTBOX_EXCHANGE, 'topic', { durable: true });
    await new Promise<void>((resolve, reject) => {
      ch.publish(
        OUTBOX_EXCHANGE,
        'subject.deleted',
        Buffer.from(
          JSON.stringify({
            event_id: 'ev_del_test_1',
            type: 'subject.deleted',
            version: 1,
            occurred_at: '2026-12-11T00:00:00Z',
            producer: 'identity-service',
            trace_id: 'tr_del_1',
            payload: { subject_id: 'u_del_1', subject_type: 'user' },
          }),
          'utf8',
        ),
        { persistent: true, contentType: 'application/json' },
        (err) => (err ? reject(err) : resolve()),
      );
    });
    await ch.close();
    await conn.close();

    await waitFor(async () => {
      const row = await prisma.member.findFirst({
        where: { room_id: roomId, name: 'Deleted user' },
      });
      return row !== null;
    });

    // Second subject deleted in the same finished room + purge twice idempotency check
    const firstBobPurge = await subjectPurge.purgeSubjectInBatches('u_del_2', 1);
    expect(firstBobPurge.membersAnonymized).toBe(1);
    expect(firstBobPurge.resultsCleared).toBe(1);

    const secondBobPurge = await subjectPurge.purgeSubjectInBatches('u_del_2', 1);
    expect(secondBobPurge).toEqual({ resultsCleared: 0, membersAnonymized: 0, roomsCleared: 0 });

    const remainingActivityIds = await prisma.result.findMany({
      where: { room_id: roomId },
      select: { activity_id: true },
    });
    expect(remainingActivityIds.every((r) => r.activity_id === null)).toBe(true);

    // Daily purge job removes rooms older than 30 days and keeps recent ones
    const oldRoomId = 'rm_old_001';
    await prisma.room.create({
      data: {
        id: oldRoomId,
        code: '23456789',
        mode: 'distance',
        target_value: 1000,
        slots: 2,
        status: 'finished',
        created_by: 'u_old',
        created_at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
      },
    });
    const purgeJobRes = await jobsService.runRoomPurgeJob(new Date(), 10);
    expect(purgeJobRes).toEqual({ skipped: false, deletedRooms: 1 });
    expect(await prisma.room.findUnique({ where: { id: oldRoomId } })).toBeNull();
    expect(await prisma.room.findUnique({ where: { id: roomId } })).not.toBeNull();

    // Also verify tryFinalizeRoom is exported and harmless on finished room
    expect(await roomsService.tryFinalizeRoom(roomId)).toBe(false);
  });

  it('re-ranks on activity.rejected/deleted, restores on appeal overturned, ignores duplicates/stale events, emits room.results_updated, and updates recent/internal results', async () => {
    const u1Jwt = await signJwt('u_rv_1', 'user', false);
    const u2Jwt = await signJwt('u_rv_2', 'user', false);
    const u3Jwt = await signJwt('u_rv_3', 'user', false);
    const u4Jwt = await signJwt('u_rv_4', 'user', false);

    // Subscribe to outbox-published room.results_updated events over RabbitMQ
    const conn = await amqp.connect(rmqUrl);
    const ch = await conn.createConfirmChannel();
    await ch.assertExchange(OUTBOX_EXCHANGE, 'topic', { durable: true });
    const captureQ = 'test.room.results_updated.capture';
    await ch.assertQueue(captureQ, { durable: false });
    await ch.bindQueue(captureQ, OUTBOX_EXCHANGE, 'room.results_updated');
    const publishedRoomUpdates: Array<Record<string, unknown>> = [];
    await ch.consume(captureQ, (msg) => {
      if (!msg) return;
      publishedRoomUpdates.push(
        JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>,
      );
      ch.ack(msg);
    });

    const fanoutPayloads: Array<Record<string, unknown>> = [];
    const unsubFanout = redisService.onRoomFanout((ev) => {
      if (ev.payload) {
        fanoutPayloads.push(ev.payload);
      }
    });

    try {
      const createRes = await request(app.getHttpServer())
        .post('/v1/rooms')
        .set('Authorization', `Bearer ${u1Jwt}`)
        .send({ mode: 'distance', target_value: 5000, slots: 4, host_name: 'First' })
        .expect(201);
      const roomId = createRes.body.data.room_id as string;
      const code = createRes.body.data.code as string;

      for (const [jwt, name] of [
        [u2Jwt, 'Second'],
        [u3Jwt, 'Third'],
        [u4Jwt, 'Leaver'],
      ] as const) {
        await request(app.getHttpServer())
          .post(`/v1/rooms/${code}/join`)
          .set('Authorization', `Bearer ${jwt}`)
          .send({ name, accepted_notice_version: '1' })
          .expect(200);
      }

      await request(app.getHttpServer())
        .post(`/v1/rooms/${roomId}/start`)
        .set('Authorization', `Bearer ${u1Jwt}`)
        .expect(200);
      await prisma.room.update({
        where: { id: roomId },
        data: { status: 'live', go_at: new Date(Date.now() - 2_000_000) },
      });

      // u4 leaves early -> stays left and unaffected
      await request(app.getHttpServer())
        .post(`/v1/rooms/${roomId}/leave`)
        .set('Authorization', `Bearer ${u4Jwt}`)
        .send({ distance_m: 1200, duration_s: 300 })
        .expect(200);

      // Seed distinct server-observed finish_s in Redis (m1=1000s, m2=1100s, m3=1100s)
      const roomMembers = await prisma.member.findMany({ where: { room_id: roomId } });
      const bySub = new Map(roomMembers.map((m) => [m.subject_id, m.id]));
      await Promise.all([
        redisService.setMemberProgress(roomId, bySub.get('u_rv_1')!, {
          distance_m: 5000,
          updated_at_ms: Date.now(),
          finish_s: 1000,
          rejected_jumps: 0,
          finished: true,
        }),
        redisService.setMemberProgress(roomId, bySub.get('u_rv_2')!, {
          distance_m: 5000,
          updated_at_ms: Date.now(),
          finish_s: 1100,
          rejected_jumps: 0,
          finished: true,
        }),
        redisService.setMemberProgress(roomId, bySub.get('u_rv_3')!, {
          distance_m: 5000,
          updated_at_ms: Date.now(),
          finish_s: 1100,
          rejected_jumps: 0,
          finished: true,
        }),
      ]);

      // u1 finishes 1st (1000s), u2 and u3 tie at 2nd (1100s)
      await request(app.getHttpServer())
        .post(`/v1/rooms/${roomId}/finish`)
        .set('Authorization', `Bearer ${u1Jwt}`)
        .send({ activity_id: 'a_rv_1', distance_m: 5000, duration_s: 1000 })
        .expect(200);
      await request(app.getHttpServer())
        .post(`/v1/rooms/${roomId}/finish`)
        .set('Authorization', `Bearer ${u2Jwt}`)
        .send({ activity_id: 'a_rv_2', distance_m: 5000, duration_s: 1100 })
        .expect(200);
      await request(app.getHttpServer())
        .post(`/v1/rooms/${roomId}/finish`)
        .set('Authorization', `Bearer ${u3Jwt}`)
        .send({ activity_id: 'a_rv_3', distance_m: 5000, duration_s: 1100 })
        .expect(200);

      const initialRes = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${u1Jwt}`)
        .expect(200);
      expect(initialRes.body.data.results_version).toBe(1);
      expect(initialRes.body.data.pending_verification_count).toBe(3);
      expect(initialRes.body.data.podium_ids).toHaveLength(3);

      const publishEvent = async (routingKey: string, envelope: Record<string, unknown>) => {
        await new Promise<void>((resolve, reject) => {
          ch.publish(
            OUTBOX_EXCHANGE,
            routingKey,
            Buffer.from(JSON.stringify(envelope), 'utf8'),
            { persistent: true, contentType: 'application/json' },
            (err) => (err ? reject(err) : resolve()),
          );
        });
      };

      // T1: u2 verified, u1 flagged -> pending_verification_count becomes 1, u1 stays ranked 1 (under_review)
      await publishEvent('activity.verified', {
        event_id: 'ev_rv_u2_ver',
        type: 'activity.verified',
        version: 1,
        occurred_at: '2026-12-12T10:01:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_rv_1',
        payload: {
          activity_id: 'a_rv_2',
          owner_id: 'u_rv_2',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-12T09:30:00.000Z',
          distance_m: 5000,
          duration_s: 1100,
          avg_pace_s_per_km: 220,
          best_km_s: 215,
          splits: [220],
          room_id: roomId,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
      });
      await publishEvent('activity.flagged', {
        event_id: 'ev_rv_u1_flg',
        type: 'activity.flagged',
        version: 1,
        occurred_at: '2026-12-12T10:02:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_rv_2',
        payload: {
          activity_id: 'a_rv_1',
          owner_id: 'u_rv_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-12T09:30:00.000Z',
          distance_m: 5000,
          duration_s: 1000,
          avg_pace_s_per_km: 200,
          risk_level: 'high',
          config_version: 1,
        },
      });

      await waitFor(async () => {
        const res = await prisma.result.findMany({ where: { room_id: roomId } });
        return (
          res.some((r) => r.activity_id === 'a_rv_2' && r.activity_status === 'verified') &&
          res.some((r) => r.activity_id === 'a_rv_1' && r.activity_status === 'needs_review')
        );
      });

      const underReviewRes = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${u1Jwt}`)
        .expect(200);
      expect(underReviewRes.body.data.pending_verification_count).toBe(2);
      expect(underReviewRes.body.data.me.verification_state).toBe('under_review');
      expect(underReviewRes.body.data.me.rank).toBe(1);

      // T2: u1 rejected -> u1 disqualified, u2 & u3 shift to tied rank 1, WS + outbox emitted
      await publishEvent('activity.rejected', {
        event_id: 'ev_rv_u1_rej',
        type: 'activity.rejected',
        version: 1,
        occurred_at: '2026-12-12T10:05:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_rv_3',
        payload: {
          activity_id: 'a_rv_1',
          owner_id: 'u_rv_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-12T09:30:00.000Z',
          distance_m: 5000,
          duration_s: 1000,
          avg_pace_s_per_km: 200,
          room_id: roomId,
          risk_level: 'high',
          config_version: 1,
          review_id: 'rv_room_1',
          source: 'review',
        },
      });

      await waitFor(
        async () =>
          publishedRoomUpdates.some(
            (ev) =>
              (ev.payload as Record<string, unknown>)?.room_id === roomId &&
              (ev.payload as Record<string, unknown>)?.reason === 'runner_disqualified',
          ) &&
          fanoutPayloads.some(
            (f) =>
              f.type === 'room.results_updated' &&
              f.room_id === roomId &&
              f.reason === 'runner_disqualified',
          ),
      );

      const dqUpdate = publishedRoomUpdates.find(
        (ev) =>
          (ev.payload as Record<string, unknown>)?.room_id === roomId &&
          (ev.payload as Record<string, unknown>)?.reason === 'runner_disqualified',
      )!;
      expect(contractValidator.validate('room.results_updated', dqUpdate)).toEqual({ valid: true });

      const afterDqU2 = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${u2Jwt}`)
        .expect(200);
      expect(afterDqU2.body.data.me).toMatchObject({
        rank: 1,
        original_rank: 2,
        verification_state: 'verified',
        can_share: true,
      });
      expect(afterDqU2.body.data.podium_ids).toHaveLength(2);
      const u1RowAfterDq = (afterDqU2.body.data.runners as Array<Record<string, unknown>>).find(
        (r) => r.original_rank === 1,
      );
      expect(u1RowAfterDq).toMatchObject({
        rank: null,
        original_rank: 1,
        verification_state: 'disqualified',
      });
      const u3RowAfterDq = (afterDqU2.body.data.runners as Array<Record<string, unknown>>).find(
        (r) => r.display_name === 'Third',
      );
      expect(u3RowAfterDq).toMatchObject({
        rank: 1,
        original_rank: 2,
        tied: true,
        verification_state: 'pending',
      });
      const u4RowAfterDq = (afterDqU2.body.data.runners as Array<Record<string, unknown>>).find(
        (r) => r.display_name === 'Leaver',
      );
      expect(u4RowAfterDq).toMatchObject({
        status: 'left',
        verification_state: 'left',
      });

      // Stored Result audit row keeps original_rank = 1
      const storedU1 = await prisma.result.findFirstOrThrow({
        where: { room_id: roomId, activity_id: 'a_rv_1' },
      });
      expect(storedU1.rank).toBe(1);
      expect(storedU1.original_rank).toBe(1);
      expect(storedU1.activity_status).toBe('rejected');

      // Recent rooms & internal results reflect adjusted ranks
      const recentU2 = await request(app.getHttpServer())
        .get('/v1/rooms/recent')
        .set('Authorization', `Bearer ${u2Jwt}`)
        .expect(200);
      const recentItemU2 = (recentU2.body.data.items as Array<Record<string, unknown>>).find(
        (i) => i.room_id === roomId,
      );
      expect(recentItemU2?.my_position).toBe(1);

      const recentU1 = await request(app.getHttpServer())
        .get('/v1/rooms/recent')
        .set('Authorization', `Bearer ${u1Jwt}`)
        .expect(200);
      const recentItemU1 = (recentU1.body.data.items as Array<Record<string, unknown>>).find(
        (i) => i.room_id === roomId,
      );
      expect(recentItemU1?.my_position).toBeNull();
      expect(recentItemU1?.my_verification_state).toBe('disqualified');

      const internalRes = await request(app.getHttpServer())
        .get(`/internal/rooms/${roomId}/results`)
        .set('X-Internal-Token', internalToken)
        .expect(200);
      const intU1 = (internalRes.body.data.results as Array<Record<string, unknown>>).find(
        (r) => r.subject_id === 'u_rv_1',
      );
      const intU2 = (internalRes.body.data.results as Array<Record<string, unknown>>).find(
        (r) => r.subject_id === 'u_rv_2',
      );
      expect(intU1).toMatchObject({
        rank: null,
        original_rank: 1,
        verification_state: 'disqualified',
      });
      expect(intU2).toMatchObject({ rank: 1, original_rank: 2, tied: true });

      // Duplicate event_id and stale earlier timestamp (T1b < T2) must be ignored
      const versionBeforeDup = afterDqU2.body.data.results_version as number;
      await publishEvent('activity.rejected', {
        event_id: 'ev_rv_u1_rej',
        type: 'activity.rejected',
        version: 1,
        occurred_at: '2026-12-12T10:05:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_rv_dup',
        payload: {
          activity_id: 'a_rv_1',
          owner_id: 'u_rv_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-12T09:30:00.000Z',
          distance_m: 5000,
          duration_s: 1000,
          avg_pace_s_per_km: 200,
          room_id: roomId,
          risk_level: 'high',
          config_version: 1,
          review_id: 'rv_room_1',
          source: 'review',
        },
      });
      await publishEvent('activity.verified', {
        event_id: 'ev_rv_u1_stale',
        type: 'activity.verified',
        version: 1,
        occurred_at: '2026-12-12T10:03:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_rv_stale',
        payload: {
          activity_id: 'a_rv_1',
          owner_id: 'u_rv_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-12T09:30:00.000Z',
          distance_m: 5000,
          duration_s: 1000,
          avg_pace_s_per_km: 200,
          best_km_s: 195,
          splits: [200],
          room_id: roomId,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
      });
      await waitFor(async () => {
        const pe = await prisma.processedEvent.findUnique({
          where: { event_id: 'ev_rv_u1_stale' },
        });
        return pe !== null;
      });
      const stillDq = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${u1Jwt}`)
        .expect(200);
      expect(stillDq.body.data.results_version).toBe(versionBeforeDup);
      expect(stillDq.body.data.me.verification_state).toBe('disqualified');
      expect(stillDq.body.data.me.can_appeal).toBe(true);
      expect(stillDq.body.data.me.can_share).toBe(false);
      expect(afterDqU2.body.data.me.can_appeal).toBe(false);

      // T3: appeal.resolved (overturned) restores u1 back to rank 1 and updates podium
      await publishEvent('appeal.resolved', {
        event_id: 'ev_rv_u1_overturned',
        type: 'appeal.resolved',
        version: 1,
        occurred_at: '2026-12-12T10:10:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_rv_4',
        payload: {
          appeal_id: 'ap_rv_1',
          activity_id: 'a_rv_1',
          user_id: 'u_rv_1',
          outcome: 'overturned',
        },
      });
      await waitFor(async () =>
        publishedRoomUpdates.some(
          (ev) =>
            (ev.payload as Record<string, unknown>)?.room_id === roomId &&
            (ev.payload as Record<string, unknown>)?.reason === 'runner_restored',
        ),
      );
      const restoredU1 = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${u1Jwt}`)
        .expect(200);
      expect(restoredU1.body.data.me).toMatchObject({
        rank: 1,
        original_rank: 1,
        verification_state: 'verified',
        can_share: true,
        can_appeal: false,
      });
      expect(restoredU1.body.data.podium_ids).toHaveLength(3);

      // Duplicate appeal.resolved (overturned) must be ignored cleanly
      const verAfterRestore = restoredU1.body.data.results_version as number;
      await publishEvent('appeal.resolved', {
        event_id: 'ev_rv_u1_overturned_dup',
        type: 'appeal.resolved',
        version: 1,
        occurred_at: '2026-12-12T10:10:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_rv_4_dup',
        payload: {
          appeal_id: 'ap_rv_1',
          activity_id: 'a_rv_1',
          user_id: 'u_rv_1',
          outcome: 'overturned',
        },
      });
      await waitFor(async () => {
        const pe = await prisma.processedEvent.findUnique({
          where: { event_id: 'ev_rv_u1_overturned_dup' },
        });
        return pe !== null;
      });
      const afterDupOverturn = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${u1Jwt}`)
        .expect(200);
      expect(afterDupOverturn.body.data.results_version).toBe(verAfterRestore);

      // T4: activity.deleted for u2 disqualifies u2 & leaves u3 at rank 2
      await publishEvent('activity.deleted', {
        event_id: 'ev_rv_u2_deleted',
        type: 'activity.deleted',
        version: 1,
        occurred_at: '2026-12-12T10:15:00.000Z',
        producer: 'activity-service',
        trace_id: 'tr_rv_5',
        payload: {
          activity_id: 'a_rv_2',
          owner_id: 'u_rv_2',
          owner_type: 'user',
          type: 'run',
          previous_status: 'verified',
          started_at: '2026-12-12T09:30:00.000Z',
          deleted_at: '2026-12-12T10:15:00.000Z',
        },
      });
      await waitFor(async () => {
        const res = await prisma.result.findFirst({
          where: { room_id: roomId, activity_id: 'a_rv_2' },
        });
        return res?.activity_status === 'deleted';
      });
      const afterDeleteU2 = await request(app.getHttpServer())
        .get(`/v1/rooms/${roomId}/results`)
        .set('Authorization', `Bearer ${u2Jwt}`)
        .expect(200);
      expect(afterDeleteU2.body.data.me).toMatchObject({
        rank: null,
        verification_state: 'disqualified',
        can_share: false,
        can_appeal: false,
      });
    } finally {
      unsubFanout();
      await ch.close().catch(() => undefined);
      await conn.close().catch(() => undefined);
    }
  });
});
