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
import { RoomWsAdapter } from '../src/modules/ws/room-ws.adapter';
import type { PrismaService } from '../src/prisma/prisma.service';
import { RedisService, roomPathKey, roomProgressKey } from '../src/redis/redis.service';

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
    reject: (err: Error) => void;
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
    waitForMessage(predicate, timeoutMs = 5_000) {
      const existing = messages.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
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
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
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

describe('Rooms WebSocket Live Race Integration (PostgreSQL + Redis + ws)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let redisContainer: StartedRedisContainer;
  let jwksServer: http.Server;
  let app1: INestApplication;
  let app2: INestApplication;
  let wsBase1: string;
  let wsBase2: string;
  let prisma: PrismaService;
  let redisService: RedisService;
  let privateKey: jose.KeyLike;

  const originalEnv = { ...process.env };

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-ws-key-1' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    console.log('[ws-integration] Generating RS256 keys and starting JWKS stub...');
    const keyPair = await jose.generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const jwk = await jose.exportJWK(keyPair.publicKey);
    const jwksJson = JSON.stringify({
      keys: [{ ...jwk, kid: 'test-ws-key-1', use: 'sig', alg: 'RS256' }],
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

    console.log('[ws-integration] Starting PostgreSQL container (postgres:16-alpine)...');
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withStartupTimeout(120_000)
      .start();
    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    console.log('[ws-integration] PostgreSQL container started.');

    console.log('[ws-integration] Starting Redis container (redis:7-alpine)...');
    redisContainer = await new RedisContainer('redis:7-alpine').withStartupTimeout(120_000).start();
    const redisUrl = redisContainer.getConnectionUrl();
    console.log('[ws-integration] Redis container started.');

    console.log('[ws-integration] Applying Prisma migrations...');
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
    process.env.REDIS_URL = redisUrl;
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = jwksUrl;
    process.env.IDENTITY_URL = 'http://127.0.0.1:1';
    process.env.INTERNAL_API_TOKEN = 'ws-integration-internal-token-12345';
    process.env.PUBLIC_BASE_URL = 'https://chalobhaage.test';
    process.env.ROOM_NOTICE_VERSION = '1';
    process.env.DISCONNECT_HOLD_S = '5';

    console.log('[ws-integration] Booting NestJS AppModule instances 1 & 2...');
    const { AppModule } = await import('../src/app.module');
    const { PrismaService: PrismaServiceClass } = await import('../src/prisma/prisma.service');

    const mod1 = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app1 = mod1.createNestApplication();
    configureApp(app1);
    app1.useWebSocketAdapter(new RoomWsAdapter(app1));
    await app1.listen(0, '127.0.0.1');
    const port1 = (app1.getHttpServer().address() as { port: number }).port;
    wsBase1 = `ws://127.0.0.1:${port1}`;

    const mod2 = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app2 = mod2.createNestApplication();
    configureApp(app2);
    app2.useWebSocketAdapter(new RoomWsAdapter(app2));
    await app2.listen(0, '127.0.0.1');
    const port2 = (app2.getHttpServer().address() as { port: number }).port;
    wsBase2 = `ws://127.0.0.1:${port2}`;

    prisma = app1.get(PrismaServiceClass);
    redisService = app1.get(RedisService);
    console.log(`[ws-integration] Ready on ${wsBase1} and ${wsBase2}`);
  });

  afterAll(async () => {
    await app1?.close();
    await app2?.close();
    await new Promise<void>((resolve) => jwksServer?.close(() => resolve()));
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

  it('refuses bad tokens (4401) and non-members (4403) with error frames', async () => {
    const hostJwt = await signJwt('u_ws_host_auth', 'user');
    const outsiderJwt = await signJwt('u_ws_outsider', 'user');
    const createRes = await request(app1.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 2000, slots: 2, host_name: 'Host' })
      .expect(201);
    const { room_id: roomId } = createRes.body.data;

    const missingToken = connectBufferedWs(`${wsBase1}/rooms/${roomId}`);
    const err1 = await missingToken.waitForMessage((m) => m.type === 'error');
    expect(err1.code).toBe('UNAUTHENTICATED');
    expect((await missingToken.waitForClose()).code).toBe(4401);

    const badToken = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=invalid.jwt.token`);
    const err2 = await badToken.waitForMessage((m) => m.type === 'error');
    expect(err2.code).toBe('UNAUTHENTICATED');
    expect((await badToken.waitForClose()).code).toBe(4401);

    const outsider = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${outsiderJwt}`);
    const err3 = await outsider.waitForMessage((m) => m.type === 'error');
    expect(err3.code).toBe('FORBIDDEN');
    expect((await outsider.waitForClose()).code).toBe(4403);
  });

  it('broadcasts lobby updates, identical go_at countdown to all clients, and standings in live mode without coordinates', async () => {
    const hostJwt = await signJwt('u_ws_live_1', 'user');
    const runnerJwt = await signJwt('u_ws_live_2', 'user');

    const createRes = await request(app1.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 1000, slots: 2, host_name: 'Host' })
      .expect(201);
    const { room_id: roomId, code, member_id: hostMemberId } = createRes.body.data;

    const clientHost = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${hostJwt}`);
    await clientHost.waitForOpen();
    const initialLobby = await clientHost.waitForMessage(
      (m) => m.type === 'lobby' && m.joined === 1,
    );
    expect(initialLobby.can_start).toBe(false);

    const joinRes = await request(app1.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${runnerJwt}`)
      .send({ name: 'Runner2', accepted_notice_version: '1' })
      .expect(200);
    const runnerMemberId = joinRes.body.data.member_id;

    const updatedLobby = await clientHost.waitForMessage(
      (m) => m.type === 'lobby' && m.joined === 2,
    );
    expect(updatedLobby.can_start).toBe(true);

    const clientRunner = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${runnerJwt}`);
    await clientRunner.waitForOpen();
    await clientRunner.waitForMessage((m) => m.type === 'lobby' && m.joined === 2);

    const startRes = await request(app1.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);
    const expectedGoAt = startRes.body.data.go_at;

    const [cd1, cd2] = await Promise.all([
      clientHost.waitForMessage((m) => m.type === 'countdown'),
      clientRunner.waitForMessage((m) => m.type === 'countdown'),
    ]);
    expect(cd1.go_at).toBe(expectedGoAt);
    expect(cd2.go_at).toBe(expectedGoAt);
    expect(cd1.server_time).toBeTruthy();

    // Progress sent before go_at is ignored
    clientHost.ws.send(JSON.stringify({ type: 'progress', distance_m: 15, t: Date.now() }));
    await new Promise((r) => setTimeout(r, 150));
    expect(clientHost.messages.some((m) => m.type === 'standings')).toBe(false);

    // Move go_at into the past (4s ago) so live progress <= 12 m/s is immediately active
    const pastGoAt = new Date(Date.now() - 4_000).toISOString();
    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: new Date(pastGoAt) },
    });
    const cachedState = await redisService.getRoomState(roomId);
    expect(cachedState).not.toBeNull();
    await redisService.setRoomState(roomId, {
      ...cachedState!,
      status: 'live',
      go_at: pastGoAt,
    });

    clientRunner.ws.send(
      JSON.stringify({
        type: 'progress',
        distance_m: 40,
        t: Date.now(),
        lat: 28.6139,
        lng: 77.209,
      }),
    );

    const standingsMsg = await clientHost.waitForMessage((m) => m.type === 'standings');
    const standings = standingsMsg.standings as Array<Record<string, unknown>>;
    expect(standings).toHaveLength(2);
    expect(standings[0].member_id).toBe(runnerMemberId);
    expect(standings[0].fraction).toBeCloseTo(0.04);
    expect(standings[0].lat).toBeUndefined();
    expect(standings[0].lng).toBeUndefined();
    expect(standings[1].member_id).toBe(hostMemberId);

    await clientHost.close();
    await clientRunner.close();
  });

  it('sends no standings or paths in results_only mode (only own distance echo)', async () => {
    const hostJwt = await signJwt('u_ws_ro_host', 'user', true);
    const guestJwt = await signJwt('g_ws_ro_guest', 'guest', false);

    const createRes = await request(app1.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 1000, slots: 2, host_name: 'Host' })
      .expect(201);
    const { room_id: roomId, code } = createRes.body.data;

    await request(app1.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ name: 'Guest', accepted_notice_version: '1' })
      .expect(200);

    await request(app1.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);

    const pastGoAt = new Date(Date.now() - 5_000).toISOString();
    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: new Date(pastGoAt) },
    });
    const cachedState = await redisService.getRoomState(roomId);
    await redisService.setRoomState(roomId, { ...cachedState!, status: 'live', go_at: pastGoAt });

    const hostWs = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${hostJwt}`);
    const guestWs = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${guestJwt}`);
    await Promise.all([hostWs.waitForOpen(), guestWs.waitForOpen()]);

    // Wait for initial progress_ack(0), then send progress over a >= 2s active observation window
    await guestWs.waitForMessage((m) => m.type === 'progress_ack' && m.distance_m === 0);

    guestWs.ws.send(
      JSON.stringify({ type: 'progress', distance_m: 30, t: Date.now(), lat: 12.97, lng: 77.59 }),
    );
    const echo1 = await guestWs.waitForMessage(
      (m) => m.type === 'progress_ack' && m.distance_m === 30,
    );
    expect(echo1.accepted).toBe(true);

    // Keep both clients active during a >= 2s observation window and send another progress update
    await new Promise((r) => setTimeout(r, 1100));
    hostWs.ws.send(JSON.stringify({ type: 'heartbeat' }));
    guestWs.ws.send(
      JSON.stringify({ type: 'progress', distance_m: 38, t: Date.now(), lat: 12.98, lng: 77.6 }),
    );
    const echo2 = await guestWs.waitForMessage(
      (m) => m.type === 'progress_ack' && m.distance_m === 38,
    );
    expect(echo2.accepted).toBe(true);

    await new Promise((r) => setTimeout(r, 1100));
    hostWs.ws.send(JSON.stringify({ type: 'heartbeat' }));
    guestWs.ws.send(
      JSON.stringify({ type: 'progress', distance_m: 45, t: Date.now(), lat: 12.99, lng: 77.61 }),
    );
    const echo3 = await guestWs.waitForMessage(
      (m) => m.type === 'progress_ack' && m.distance_m === 45,
    );
    expect(echo3.accepted).toBe(true);

    expect(hostWs.messages.some((m) => m.type === 'standings')).toBe(false);
    expect(hostWs.messages.some((m) => m.type === 'path')).toBe(false);
    expect(guestWs.messages.some((m) => m.type === 'standings')).toBe(false);
    expect(guestWs.messages.some((m) => m.type === 'path')).toBe(false);

    // Paths channel refused for premium user in results_only room
    const pathsWs = connectBufferedWs(`${wsBase1}/rooms/${roomId}/paths?token=${hostJwt}`);
    const err = await pathsWs.waitForMessage((m) => m.type === 'error');
    expect(err.code).toBe('FORBIDDEN');
    expect((await pathsWs.waitForClose()).code).toBe(4403);

    await hostWs.close();
    await guestWs.close();
  });

  it('gates premium path channel (guest and non-premium refused, premium allowed to receive others routes)', async () => {
    const premJwt = await signJwt('u_ws_prem', 'user', true);
    const stdJwt = await signJwt('u_ws_std', 'user', false);
    const guestJwt = await signJwt('g_ws_other', 'guest', false);

    const createRes = await request(app1.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${premJwt}`)
      .send({ mode: 'distance', target_value: 2000, slots: 2, host_name: 'PremHost' })
      .expect(201);
    const { room_id: roomId, code } = createRes.body.data;

    const stdJoin = await request(app1.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${stdJwt}`)
      .send({ name: 'StdRunner', accepted_notice_version: '1' })
      .expect(200);
    const stdMemberId = stdJoin.body.data.member_id;

    await request(app1.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${premJwt}`)
      .expect(200);

    const pastGoAt = new Date(Date.now() - 4_000).toISOString();
    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: new Date(pastGoAt) },
    });
    const cachedState = await redisService.getRoomState(roomId);
    await redisService.setRoomState(roomId, { ...cachedState!, status: 'live', go_at: pastGoAt });

    // Non-premium user refused on /paths
    const stdPaths = connectBufferedWs(`${wsBase1}/rooms/${roomId}/paths?token=${stdJwt}`);
    expect((await stdPaths.waitForClose()).code).toBe(4403);

    // Guest refused on /paths
    const guestPaths = connectBufferedWs(`${wsBase1}/rooms/${roomId}/paths?token=${guestJwt}`);
    expect((await guestPaths.waitForClose()).code).toBe(4403);

    // Premium user allowed on /paths and receives other member's route
    const premPaths = connectBufferedWs(`${wsBase1}/rooms/${roomId}/paths?token=${premJwt}`);
    await premPaths.waitForOpen();

    const stdMain = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${stdJwt}`);
    await stdMain.waitForOpen();

    stdMain.ws.send(
      JSON.stringify({ type: 'progress', distance_m: 25, t: Date.now(), lat: 19.076, lng: 72.877 }),
    );

    const pathMsg = await premPaths.waitForMessage((m) => m.type === 'path');
    expect(pathMsg.member_id).toBe(stdMemberId);
    expect(pathMsg.points).toEqual([expect.objectContaining({ lat: 19.076, lng: 72.877 })]);

    const storedPoints = await redisService
      .getClient()
      .lrange(roomPathKey(roomId, stdMemberId), 0, -1);
    expect(storedPoints).toHaveLength(1);

    await premPaths.close();
    await stdMain.close();
  });

  it('rejects speed jumps non-fatally and counts them, and handles disconnect hold + reconnect', async () => {
    const hostJwt = await signJwt('u_ws_hb_1', 'user');
    const runnerJwt = await signJwt('u_ws_hb_2', 'user');

    const createRes = await request(app1.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 2000, slots: 2, host_name: 'Host' })
      .expect(201);
    const { room_id: roomId, code } = createRes.body.data;

    const runnerJoin = await request(app1.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${runnerJwt}`)
      .send({ name: 'Runner', accepted_notice_version: '1' })
      .expect(200);
    const runnerMemberId = runnerJoin.body.data.member_id;

    await request(app1.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);

    const pastGoAt = new Date(Date.now() - 4_000).toISOString();
    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: new Date(pastGoAt) },
    });
    const cachedState = await redisService.getRoomState(roomId);
    await redisService.setRoomState(roomId, { ...cachedState!, status: 'live', go_at: pastGoAt });

    const hostWs = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${hostJwt}`);
    const runnerWs = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${runnerJwt}`);
    await Promise.all([hostWs.waitForOpen(), runnerWs.waitForOpen()]);

    // Valid progress (20m in 4s = 5 m/s)
    runnerWs.ws.send(JSON.stringify({ type: 'progress', distance_m: 20, t: Date.now() }));
    await runnerWs.waitForMessage((m) => m.type === 'progress_ack' && m.distance_m === 20);

    // Speed jump (1000m right away -> >12 m/s), counted and non-fatal
    runnerWs.ws.send(JSON.stringify({ type: 'progress', distance_m: 1000, t: Date.now() }));
    const rejected = await runnerWs.waitForMessage((m) => m.type === 'progress_rejected');
    expect(rejected.reason).toBe('SPEED_JUMP');
    expect(rejected.distance_m).toBe(20);
    expect(rejected.rejected_jumps).toBe(1);

    const storedRaw = await redisService.getClient().hget(roomProgressKey(roomId), runnerMemberId);
    expect(JSON.parse(storedRaw!).rejected_jumps).toBe(1);

    // Reconnect inside hold window (< 5s) stays active (no left member_state)
    await runnerWs.close();
    await new Promise((r) => setTimeout(r, 400));
    const runnerReconnFast = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${runnerJwt}`);
    await runnerReconnFast.waitForOpen();
    await runnerReconnFast.waitForMessage((m) => m.type === 'standings');
    expect(
      hostWs.messages.some(
        (m) => m.type === 'member_state' && m.member_id === runnerMemberId && m.state === 'left',
      ),
    ).toBe(false);

    // Disconnect and stay silent past DISCONNECT_HOLD_S (5s) -> marked disconnected (never left) with last distance 20
    await runnerReconnFast.close();
    const keepHostAlive = setInterval(() => {
      if (hostWs.ws.readyState === WebSocket.OPEN) {
        hostWs.ws.send(JSON.stringify({ type: 'heartbeat' }));
      }
    }, 1500);
    try {
      const disconnectedMsg = await hostWs.waitForMessage(
        (m) =>
          m.type === 'member_state' && m.member_id === runnerMemberId && m.state === 'disconnected',
        10_000,
      );
      expect(disconnectedMsg.distance_m).toBe(20);
      expect(
        hostWs.messages.some(
          (m) => m.type === 'member_state' && m.member_id === runnerMemberId && m.state === 'left',
        ),
      ).toBe(false);
    } finally {
      clearInterval(keepHostAlive);
    }

    // Reconnect before room finishes -> returns to active
    const runnerReconnAfterDrop = connectBufferedWs(
      `${wsBase1}/rooms/${roomId}?token=${runnerJwt}`,
    );
    await runnerReconnAfterDrop.waitForOpen();
    const activeMsg = await hostWs.waitForMessage(
      (m) => m.type === 'member_state' && m.member_id === runnerMemberId && m.state === 'active',
    );
    expect(activeMsg.distance_m).toBe(20);

    await hostWs.close();
    await runnerReconnAfterDrop.close();
  });

  it('closes oversized frames (>1 KB) and flooding clients (>10 msg/s), and fans out across two instances', async () => {
    const hostJwt = await signJwt('u_ws_inst_1', 'user');
    const runnerJwt = await signJwt('u_ws_inst_2', 'user');

    const createRes = await request(app1.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 2000, slots: 2, host_name: 'InstHost' })
      .expect(201);
    const { room_id: roomId, code } = createRes.body.data;

    // Connect host to instance 1, join on instance 1, connect runner to instance 2
    const hostOnApp1 = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${hostJwt}`);
    await hostOnApp1.waitForOpen();

    await request(app1.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${runnerJwt}`)
      .send({ name: 'InstRunner', accepted_notice_version: '1' })
      .expect(200);

    const runnerOnApp2 = connectBufferedWs(`${wsBase2}/rooms/${roomId}?token=${runnerJwt}`);
    await runnerOnApp2.waitForOpen();
    await runnerOnApp2.waitForMessage((m) => m.type === 'lobby');

    // Start on instance 1 -> instance 2 client receives countdown with same go_at
    const startRes = await request(app1.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);
    const cdOnApp2 = await runnerOnApp2.waitForMessage((m) => m.type === 'countdown');
    expect(cdOnApp2.go_at).toBe(startRes.body.data.go_at);

    // Oversized frame > 1024 bytes -> closed with 1009
    const bigClient = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${hostJwt}`);
    await bigClient.waitForOpen();
    bigClient.ws.send(JSON.stringify({ type: 'heartbeat', pad: 'x'.repeat(1100) }));
    const bigErr = await bigClient.waitForMessage((m) => m.type === 'error');
    expect(bigErr.code).toBe('PAYLOAD_TOO_LARGE');
    expect((await bigClient.waitForClose()).code).toBe(1009);

    // Flooding > 10 messages/s -> closed with 1008
    const floodClient = connectBufferedWs(`${wsBase1}/rooms/${roomId}?token=${hostJwt}`);
    await floodClient.waitForOpen();
    for (let i = 0; i < 11; i++) {
      floodClient.ws.send(JSON.stringify({ type: 'heartbeat' }));
    }
    const floodErr = await floodClient.waitForMessage((m) => m.type === 'error');
    expect(floodErr.code).toBe('RATE_LIMITED');
    expect((await floodClient.waitForClose()).code).toBe(1008);

    await hostOnApp1.close();
    await runnerOnApp2.close();
  });
});
