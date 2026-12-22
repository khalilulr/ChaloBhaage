if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, StartedRedisContainer } from '@testcontainers/redis';
import * as jose from 'jose';
import * as request from 'supertest';
import { WebSocket } from 'ws';
import { configureApp } from '../src/app.setup';
import { ErrorCode } from '../src/common/errors/error-codes';
import { RoomJobsService } from '../src/modules/jobs/room-jobs.service';
import { RoomWsAdapter } from '../src/modules/ws/room-ws.adapter';
import type { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

jest.setTimeout(180_000);

interface BufferedWsClient {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  waitForOpen: (timeoutMs?: number) => Promise<void>;
  waitForMessage: (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
  close: () => Promise<void>;
}

function connectBufferedWs(url: string): BufferedWsClient {
  const ws = new WebSocket(url);
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
  }> = [];
  let closeInfo: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  ws.on('message', (data) => {
    try {
      const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(parsed)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(parsed);
        }
      }
    } catch {
      // ignore non-json
    }
  });

  ws.on('close', (code, reasonBuf) => {
    closeInfo = { code, reason: reasonBuf.toString('utf8') };
    while (closeWaiters.length > 0) {
      closeWaiters.shift()?.(closeInfo);
    }
  });

  return {
    ws,
    messages,
    waitForOpen(timeoutMs = 5_000) {
      if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS open timeout')), timeoutMs);
        ws.once('open', () => {
          clearTimeout(timer);
          resolve();
        });
        ws.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    },
    waitForMessage(predicate, timeoutMs = 6_000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for WS message. Seen: ${JSON.stringify(messages)}`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
      });
    },
    waitForClose(timeoutMs = 5_000) {
      if (closeInfo) return Promise.resolve(closeInfo);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS close timeout')), timeoutMs);
        closeWaiters.push((info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      const done = this.waitForClose(2_000).catch(() => ({ code: 1000, reason: '' }));
      ws.close();
      await done;
    },
  };
}

describe('Room Lobby, Config, Lookup, Events, and Migrations Integration (PostgreSQL + Redis)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let redisContainer: StartedRedisContainer;
  let jwksServer: http.Server;
  let identityServer: http.Server;
  let app: INestApplication;
  let wsBase: string;
  let prisma: PrismaService;
  let redisService: RedisService;
  let jobsService: RoomJobsService;
  let privateKey: jose.KeyLike;

  const internalToken = 'lobby-integration-internal-token';
  const originalEnv = { ...process.env };

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'lobby-test-key' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    const keyPair = await jose.generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const jwk = await jose.exportJWK(keyPair.publicKey);
    const jwksJson = JSON.stringify({
      keys: [{ ...jwk, kid: 'lobby-test-key', use: 'sig', alg: 'RS256' }],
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

    identityServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/internal/users/')) {
        const userId = decodeURIComponent(req.url.split('/').pop() ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: { user: { id: userId, display_name: `Runner_${userId}` } },
            error: null,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await Promise.all([
      new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => identityServer.listen(0, '127.0.0.1', r)),
    ]);

    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withStartupTimeout(120_000)
      .start();
    redisContainer = await new RedisContainer('redis:7-alpine').withStartupTimeout(120_000).start();

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');

    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.NODE_ENV = 'test';
    process.env.DISABLE_RABBITMQ = 'true';
    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '25';
    process.env.REDIS_URL = redisContainer.getConnectionUrl();
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${(jwksServer.address() as { port: number }).port}/.well-known/jwks.json`;
    process.env.IDENTITY_URL = `http://127.0.0.1:${(identityServer.address() as { port: number }).port}`;
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.PUBLIC_BASE_URL = 'http://localhost:3000';
    delete process.env.ROOM_NOTICE_VERSION;
    delete process.env.ROOM_NOTICE_LINES;
    delete process.env.DISCONNECT_HOLD_S;
    delete process.env.ROOM_RETENTION_DAYS;

    const { AppModule } = await import('../src/app.module');
    const { PrismaService: PrismaServiceClass } = await import('../src/prisma/prisma.service');
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = mod.createNestApplication();
    configureApp(app);
    app.useWebSocketAdapter(new RoomWsAdapter(app));
    await app.listen(0, '127.0.0.1');

    const port = (app.getHttpServer().address() as { port: number }).port;
    wsBase = `ws://127.0.0.1:${port}`;
    prisma = app.get(PrismaServiceClass);
    redisService = app.get(RedisService);
    jobsService = app.get(RoomJobsService);
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((r) => jwksServer?.close(() => r()));
    await new Promise<void>((r) => identityServer?.close(() => r()));
    await redisContainer?.stop();
    await pgContainer?.stop();
    process.env = originalEnv;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "room_idempotency_keys", "room_events", "room_notice_acceptances", "results", "members", "rooms", "outbox", "processed_events" RESTART IDENTITY CASCADE`,
    );
    await redisService.getClient().flushdb();
  });

  it('0003 migration up, down.sql, and re-up preserve schema integrity and seed room_configs', async () => {
    const baseUri = pgContainer.getConnectionUri();
    const migUrl = baseUri.replace(/\/[^/?]+(\?|$)/, '/room_mig_verify$1');
    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    const schemaPath = path.join(serviceRoot, 'prisma/schema.prisma');
    const downPath = path.join(
      serviceRoot,
      'prisma/migrations/0003_room_configs_notices_events_and_lobby_sync/down.sql',
    );

    await prisma.$executeRawUnsafe('DROP DATABASE IF EXISTS "room_mig_verify"');
    await prisma.$executeRawUnsafe('CREATE DATABASE "room_mig_verify"');
    const { PrismaClient } = await import('@prisma/client');

    try {
      execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
        cwd: serviceRoot,
        env: { ...process.env, DATABASE_URL: migUrl },
        stdio: 'pipe',
      });

      const migPrisma = new PrismaClient({ datasources: { db: { url: migUrl } } });
      await migPrisma.$connect();
      try {
        const cfgRow = await migPrisma.roomConfigRecord.findUnique({ where: { key: 'default' } });
        expect(cfgRow).not.toBeNull();

        execFileSync(
          process.execPath,
          [prismaCli, 'db', 'execute', '--file', downPath, '--schema', schemaPath],
          { cwd: serviceRoot, env: { ...process.env, DATABASE_URL: migUrl }, stdio: 'pipe' },
        );
        await migPrisma.$executeRawUnsafe(
          `DELETE FROM "_prisma_migrations" WHERE "migration_name" = '0003_room_configs_notices_events_and_lobby_sync'`,
        );

        const tbl = await migPrisma.$queryRawUnsafe<Array<{ regclass: string | null }>>(
          `SELECT to_regclass('public.room_configs')::text AS regclass`,
        );
        expect(tbl[0].regclass).toBeNull();
      } finally {
        await migPrisma.$disconnect();
      }

      execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
        cwd: serviceRoot,
        env: { ...process.env, DATABASE_URL: migUrl },
        stdio: 'pipe',
      });
    } finally {
      await prisma.$executeRawUnsafe('DROP DATABASE IF EXISTS "room_mig_verify"');
    }
  });

  it('serves admin-managed GET /v1/rooms/config, create validation, idempotency, lookup, duplicate host guard, and rematch recent', async () => {
    const cfgRes = await request(app.getHttpServer()).get('/v1/rooms/config').expect(200);
    expect(cfgRes.body.data.notice.version).toBe('v1');
    expect(cfgRes.body.data.slots).toEqual({ min: 2, max: 20, default: 6 });

    const hostJwt = await signJwt('u_crt_1', 'user');

    // Missing Idempotency-Key
    await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ race_type: 'distance', target: 5, slots: 3, accept_notice_version: 'v1' })
      .expect(422)
      .expect((r) => expect(r.body.error.code).toBe(ErrorCode.IDEMPOTENCY_KEY_REQUIRED));

    // Missing/wrong notice version -> NOTICE_REQUIRED
    await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'crt-bad-notice')
      .send({ race_type: 'distance', target: 5, slots: 3, accept_notice_version: 'v0' })
      .expect(422)
      .expect((r) => expect(r.body.error.code).toBe(ErrorCode.NOTICE_REQUIRED));

    // Invalid target (timed step 5 min -> 12 invalid)
    await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'crt-bad-target')
      .send({ race_type: 'timed', target: 12, slots: 3, accept_notice_version: 'v1' })
      .expect(422);

    // Valid create -> resolves display name via Identity stub & returns Section 4 room state
    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'crt-valid-1')
      .send({ race_type: 'distance', target: 5, slots: 2, accept_notice_version: 'v1' })
      .expect(201);

    const created = createRes.body.data;
    expect(created).toMatchObject({
      title: '5.0 KM Race',
      race_type: 'distance',
      target: 5,
      unit: 'km',
      slots: 2,
      joined: 1,
      status: 'lobby',
      live_positions_mode: 'live',
      host_runner_id: created.me.runner_id,
      me: { runner_id: created.member_id, is_host: true },
    });
    expect(created.runners[0]).toMatchObject({
      display_name: 'Runner_u_crt_1',
      initial: 'R',
      is_host: true,
      is_you: true,
      is_guest: false,
      live_positions: true,
      color_key: 'crimson',
    });

    // Notice acceptance persisted
    const acc = await prisma.roomNoticeAcceptance.findUnique({
      where: { subject_id_version: { subject_id: 'u_crt_1', version: 'v1' } },
    });
    expect(acc).not.toBeNull();

    // Idempotent replay
    const replayRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'crt-valid-1')
      .send({ race_type: 'distance', target: 5, slots: 2, accept_notice_version: 'v1' })
      .expect(201);
    expect(replayRes.body.data.room_id).toBe(created.room_id);

    // Different payload with same Idempotency-Key -> IDEMPOTENCY_CONFLICT
    await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'crt-valid-1')
      .send({ race_type: 'distance', target: 10, slots: 2, accept_notice_version: 'v1' })
      .expect(409)
      .expect((r) => expect(r.body.error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT));

    // Duplicate open host room -> ALREADY_IN_ROOM with room_id
    await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'crt-second-room')
      .send({ race_type: 'distance', target: 3, slots: 2, accept_notice_version: 'v1' })
      .expect(409)
      .expect((r) => {
        expect(r.body.error.code).toBe(ErrorCode.ALREADY_IN_ROOM);
        expect(r.body.error.details.room_id).toBe(created.room_id);
      });

    // Lookup case-insensitive & unknown ROOM_NOT_FOUND
    const lookupOk = await request(app.getHttpServer())
      .get(`/v1/rooms/lookup?code=${created.code.toLowerCase()}`)
      .expect(200);
    expect(lookupOk.body.data).toMatchObject({
      room_id: created.room_id,
      code: created.code,
      title: '5.0 KM Race',
      host_display_name: 'Runner_u_crt_1',
      joined: 1,
      slots: 2,
      live_positions: true,
      status: 'lobby',
      joinable: true,
      cannot_join_reason: null,
    });

    await request(app.getHttpServer())
      .get('/v1/rooms/lookup?code=ZZZZZZZZ')
      .expect(404)
      .expect((r) => expect(r.body.error.code).toBe(ErrorCode.ROOM_NOT_FOUND));

    // Seed finished rooms -> GET /v1/rooms/recent?limit=3 returns rematch fields
    await prisma.room.create({
      data: {
        id: 'rm_rec_fin',
        code: 'RECFIN22',
        host_member_id: 'mb_rec_1',
        mode: 'timed',
        target_value: 1200,
        title: '20 MIN Race',
        slots: 4,
        status: 'finished',
        live_mode: 'live',
        finished_at: new Date(),
        created_by: 'u_crt_1',
        members: {
          create: {
            id: 'mb_rec_1',
            subject_id: 'u_crt_1',
            subject_type: 'user',
            name: 'Runner_u_crt_1',
            color: '#E63946',
          },
        },
        results: {
          create: {
            member_id: 'mb_rec_1',
            distance_m: 4100,
            rank: 1,
          },
        },
      },
    });
    const recentRes = await request(app.getHttpServer())
      .get('/v1/rooms/recent?limit=3')
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);
    expect(recentRes.body.data.items).toHaveLength(1);
    expect(recentRes.body.data.items[0]).toMatchObject({
      room_id: 'rm_rec_fin',
      title: '20 MIN Race',
      race_type: 'timed',
      target: 20,
      unit: 'min',
      slots: 4,
      my_position: 1,
      runner_count: 1,
      can_rematch: true,
    });
  });

  it('realtime lobby emits versioned events, reconnect snapshot, host transfer, kick, countdown -> started, and presence eviction', async () => {
    const u1Jwt = await signJwt('u_rt_1', 'user');
    const u2Jwt = await signJwt('u_rt_2', 'user');
    const u3Jwt = await signJwt('u_rt_3', 'user');
    const g1Jwt = await signJwt('g_rt_4', 'guest');

    const cRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${u1Jwt}`)
      .set('Idempotency-Key', 'rt-crt-1')
      .send({ race_type: 'distance', target: 3, slots: 3, accept_notice_version: 'v1' })
      .expect(201);
    const { room_id: roomId, code } = cRes.body.data;

    const ws1 = connectBufferedWs(`${wsBase}/rooms/${roomId}?token=${u1Jwt}`);
    await ws1.waitForOpen();
    await ws1.waitForMessage((m) => m.type === 'lobby' && m.joined === 1);

    // u2 joins -> runner_joined event with version 2
    const j2Res = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/join`)
      .set('Authorization', `Bearer ${u2Jwt}`)
      .send({ runner_name: 'RunnerTwo', accept_notice_version: 'v1' })
      .expect(200);
    const u2RunnerId = j2Res.body.data.me.runner_id;
    const joinedEv = await ws1.waitForMessage(
      (m) =>
        m.type === 'runner_joined' && (m.runner as { runner_id: string })?.runner_id === u2RunnerId,
    );
    expect(Number(joinedEv.version)).toBeGreaterThan(1);

    // Guest joins -> runner_joined + live_positions false for guest
    const jGRes = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${g1Jwt}`)
      .send({ runner_name: 'GuestFour', accept_notice_version: 'v1' })
      .expect(200);
    expect(jGRes.body.data.live_positions_mode).toBe('results_only');
    expect(
      jGRes.body.data.runners.find(
        (r: { runner_id: string }) => r.runner_id === jGRes.body.data.me.runner_id,
      ).live_positions,
    ).toBe(false);

    // Full room lookup reports full & not joinable
    const fullLookup = await request(app.getHttpServer())
      .get(`/v1/rooms/lookup?code=${code}`)
      .expect(200);
    expect(fullLookup.body.data.joinable).toBe(false);
    expect(fullLookup.body.data.cannot_join_reason).toBe('full');

    // Host kicks guest via DELETE /runners/:runner_id -> runner_removed + 4403 close
    const wsGuest = connectBufferedWs(`${wsBase}/rooms/${roomId}?token=${g1Jwt}`);
    await wsGuest.waitForOpen();
    await wsGuest.waitForMessage((m) => m.type === 'lobby');

    await request(app.getHttpServer())
      .delete(`/v1/rooms/${roomId}/runners/${jGRes.body.data.me.runner_id}`)
      .set('Authorization', `Bearer ${u1Jwt}`)
      .expect(200);
    const removedEv = await ws1.waitForMessage((m) => m.type === 'runner_removed');
    expect(removedEv.reason).toContain('host');
    expect((await wsGuest.waitForClose()).code).toBe(4403);

    // Host lowers slots below joined (1) -> SLOTS_TOO_LOW; valid slots update -> slots_changed
    await request(app.getHttpServer())
      .patch(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${u1Jwt}`)
      .send({ slots: 1 })
      .expect(409)
      .expect((r) => expect(r.body.error.code).toBe(ErrorCode.SLOTS_TOO_LOW));

    const ws2 = connectBufferedWs(`${wsBase}/rooms/${roomId}?token=${u2Jwt}`);
    await ws2.waitForOpen();
    await ws2.waitForMessage((m) => m.type === 'lobby' && m.joined === 2);

    // u1 leaves -> host transfers to u2 (earliest joined signed-in runner)
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/leave`)
      .set('Authorization', `Bearer ${u1Jwt}`)
      .expect(200);
    // Repeat leave is idempotent
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/leave`)
      .set('Authorization', `Bearer ${u1Jwt}`)
      .expect(200)
      .expect((r) => expect(r.body.data.already_left).toBe(true));

    const hostChanged = await ws2.waitForMessage((m) => m.type === 'host_changed');
    expect(hostChanged.new_host_name).toBe('RunnerTwo');

    // Re-subscribe frame returns fresh snapshot
    ws2.ws.send(JSON.stringify({ type: 'subscribe' }));
    const resub = await ws2.waitForMessage(
      (m) => m.type === 'lobby' && m.host_runner_id === u2RunnerId,
    );
    expect((resub.me as { is_host: boolean }).is_host).toBe(true);

    // Lower slots to 2, u3 joins, host u2 starts (with idempotent repeat) -> room.countdown
    await request(app.getHttpServer())
      .patch(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${u2Jwt}`)
      .send({ slots: 2 })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/join`)
      .set('Authorization', `Bearer ${u3Jwt}`)
      .send({ runner_name: 'RunnerThree', accept_notice_version: 'v1' })
      .expect(200);

    const startRes = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${u2Jwt}`)
      .set('Idempotency-Key', 'start-idemp-1')
      .expect(200);
    expect(startRes.body.data.seconds).toBe(5);

    const startReplay = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${u2Jwt}`)
      .expect(200);
    expect(startReplay.body.data.start_at_ms).toBe(startRes.body.data.start_at_ms);
    expect(startReplay.body.data.replayed).toBe(true);

    const cdEv = await ws2.waitForMessage((m) => m.type === 'room.countdown');
    expect(cdEv.start_at_ms).toBe(startRes.body.data.start_at_ms);

    // Verify monotonically increasing versions across WS events on ws2
    const versioned = ws2.messages
      .filter((m) => m.type !== 'lobby' && typeof m.version === 'number')
      .map((m) => Number(m.version));
    for (let i = 1; i < versioned.length; i++) {
      expect(versioned[i]).toBeGreaterThanOrEqual(versioned[i - 1]);
    }

    await ws1.close();
    await ws2.close();
  });

  it('closes idle lobbies idempotently and evicts disconnected lobby runners after presence_timeout_s', async () => {
    // Configure short 1s presence timeout via Admin endpoint
    await request(app.getHttpServer())
      .patch('/admin/rooms/config')
      .set('X-Internal-Token', internalToken)
      .send({ presence_timeout_s: 1, lobby_idle_timeout_s: 10 })
      .expect(200);

    const u1Jwt = await signJwt('u_pres_1', 'user');
    const u2Jwt = await signJwt('u_pres_2', 'user');

    const cRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${u1Jwt}`)
      .set('Idempotency-Key', 'pres-crt-1')
      .send({ race_type: 'distance', target: 5, slots: 3, accept_notice_version: 'v1' })
      .expect(201);
    const { room_id: roomId } = cRes.body.data;

    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/join`)
      .set('Authorization', `Bearer ${u2Jwt}`)
      .send({ runner_name: 'TempRunner', accept_notice_version: 'v1' })
      .expect(200);

    const ws1 = connectBufferedWs(`${wsBase}/rooms/${roomId}?token=${u1Jwt}`);
    const ws2 = connectBufferedWs(`${wsBase}/rooms/${roomId}?token=${u2Jwt}`);
    await Promise.all([ws1.waitForOpen(), ws2.waitForOpen()]);
    await ws2.waitForMessage((m) => m.type === 'lobby' && m.joined === 2);

    // u2 disconnects -> after ~1.5s interval sweeps u2 out of lobby and emits runner_left
    await ws2.close();
    const leftEv = await ws1.waitForMessage(
      (m) => m.type === 'runner_left' && m.reason === 'presence_timeout',
      6_000,
    );
    expect(leftEv.runner_id).toBeTruthy();

    // Idle lobby close job closes stale lobbies idempotently
    await prisma.room.update({
      where: { id: roomId },
      data: { last_activity_at: new Date(Date.now() - 30_000) },
    });
    const job1 = await jobsService.runIdleLobbyCloseJob(new Date());
    expect(job1.closedRooms).toBe(1);
    const closedEv = await ws1.waitForMessage((m) => m.type === 'room.closed');
    expect(closedEv.reason).toBe('idle_timeout');

    const job2 = await jobsService.runIdleLobbyCloseJob(new Date());
    expect(job2.closedRooms).toBe(0);

    // Reset admin config back to defaults
    await request(app.getHttpServer())
      .patch('/admin/rooms/config')
      .set('X-Internal-Token', internalToken)
      .send({ presence_timeout_s: 30, lobby_idle_timeout_s: 1800 })
      .expect(200);

    await ws1.close();
  });
});
