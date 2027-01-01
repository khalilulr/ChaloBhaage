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
import { RoomConfigService } from '../src/common/config/room-config.service';
import { RoomsService } from '../src/modules/rooms/rooms.service';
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

describe('Live Race & Results Server-Driven Integration', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let redisContainer: StartedRedisContainer;
  let jwksServer: http.Server;
  let activityStubServer: http.Server;
  let app: INestApplication;
  let wsBase: string;
  let prisma: PrismaService;
  let redisService: RedisService;
  let roomsService: RoomsService;
  let roomConfigService: RoomConfigService;
  let privateKey: jose.KeyLike;

  const activityStatusMap = new Map<string, string>();
  const partialCalls: Array<Record<string, unknown>> = [];
  let failNextRoomPartial = false;
  const originalEnv = { ...process.env };

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-lr-key-1' })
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
      keys: [{ ...jwk, kid: 'test-lr-key-1', use: 'sig', alg: 'RS256' }],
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
    const jwksPort = (jwksServer.address() as { port: number }).port;

    activityStubServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/internal/activities/room-partial') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          if (failNextRoomPartial) {
            failNextRoomPartial = false;
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                data: null,
                error: {
                  code: 'SERVICE_UNAVAILABLE',
                  message: 'Temporary activity-service outage',
                },
              }),
            );
            return;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
            string,
            unknown
          >;
          partialCalls.push(body);
          const id = `a_partial_${String(body['client_run_id'] ?? partialCalls.length)}`;
          activityStatusMap.set(id, 'left');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: {
                activity_id: id,
                status: 'left',
                distance_m: Number(body['distance_m'] ?? 0),
                duration_s: Number(body['duration_s'] ?? 0),
                replayed: partialCalls.length > 1,
              },
              error: null,
            }),
          );
        });
        return;
      }

      if (req.method === 'GET' && req.url?.startsWith('/internal/activities/')) {
        const actId = decodeURIComponent(req.url.slice('/internal/activities/'.length));
        const st = activityStatusMap.get(actId);
        if (!st) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: null, error: { code: 'NOT_FOUND' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: actId, status: st, room_id: null }, error: null }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => activityStubServer.listen(0, '127.0.0.1', resolve));
    const actPort = (activityStubServer.address() as { port: number }).port;

    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withStartupTimeout(120_000)
      .start();
    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;

    redisContainer = await new RedisContainer('redis:7-alpine').withStartupTimeout(120_000).start();
    const redisUrl = redisContainer.getConnectionUrl();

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
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${jwksPort}/.well-known/jwks.json`;
    process.env.IDENTITY_URL = 'http://127.0.0.1:1';
    process.env.ACTIVITY_URL = `http://127.0.0.1:${actPort}`;
    process.env.INTERNAL_API_TOKEN = 'lr-integration-internal-token-12345';
    process.env.PUBLIC_BASE_URL = 'https://chalobhaage.test';
    process.env.ROOM_NOTICE_VERSION = '1';
    process.env.DISCONNECT_HOLD_S = '30';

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
    roomsService = app.get(RoomsService);
    roomConfigService = app.get(RoomConfigService);
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer?.close(() => resolve()));
    await new Promise<void>((resolve) => activityStubServer?.close(() => resolve()));
    await redisContainer?.stop();
    await pgContainer?.stop();
    process.env = originalEnv;
  });

  it('delivers server-driven standings, version ordering, disconnect/reconnect, mid-race leave partial activity, idempotent finish, race.ended, results & Pro paths', async () => {
    const proJwt = await signJwt('u_lr_1', 'user', true);
    const stdJwt = await signJwt('u_lr_2', 'user', false);
    const leaverJwt = await signJwt('u_lr_3', 'user', false);
    const outsiderJwt = await signJwt('u_lr_outsider', 'user', true);

    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${proJwt}`)
      .set('Idempotency-Key', 'create-lr-room-1')
      .send({
        race_type: 'distance',
        target: 5,
        slots: 3,
        host_name: 'Aarav',
        accept_notice_version: '1',
      })
      .expect(201);
    const roomId = createRes.body.data.room_id as string;
    const code = createRes.body.data.code as string;
    const proMemberId = createRes.body.data.member_id as string;

    const j2 = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${stdJwt}`)
      .send({ runner_name: 'Meera', accept_notice_version: '1' })
      .expect(200);
    const stdMemberId = j2.body.data.member_id as string;

    const j3 = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${leaverJwt}`)
      .send({ runner_name: 'Rohan', accept_notice_version: '1' })
      .expect(200);
    const leaverMemberId = j3.body.data.member_id as string;

    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${proJwt}`)
      .expect(200);

    // Move go_at 30s into the past so room is live
    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: new Date(Date.now() - 30_000) },
    });
    await redisService.setRoomState(roomId, {
      id: roomId,
      code,
      host_member_id: proMemberId,
      mode: 'distance',
      target_value: 5000,
      slots: 3,
      status: 'live',
      live_mode: 'live',
      event_version: 5,
      go_at: new Date(Date.now() - 30_000).toISOString(),
      finished_at: null,
      members: [
        {
          id: proMemberId,
          subject_id: 'u_lr_1',
          subject_type: 'user',
          name: 'Aarav',
          color: '#E63946',
          premium: true,
          is_host: true,
          connected: true,
          left_at: null,
        },
        {
          id: stdMemberId,
          subject_id: 'u_lr_2',
          subject_type: 'user',
          name: 'Meera',
          color: '#2A9D8F',
          premium: false,
          is_host: false,
          connected: true,
          left_at: null,
        },
        {
          id: leaverMemberId,
          subject_id: 'u_lr_3',
          subject_type: 'user',
          name: 'Rohan',
          color: '#E9C46A',
          premium: false,
          is_host: false,
          connected: true,
          left_at: null,
        },
      ],
    });

    const proWs = connectBufferedWs(`${wsBase}/rooms/${roomId}?token=${proJwt}`);
    await proWs.waitForOpen();
    await proWs.waitForMessage((m) => m.type === 'standings');

    const stdWs = connectBufferedWs(`${wsBase}/rooms/${roomId}?token=${stdJwt}`);
    await stdWs.waitForOpen();
    await stdWs.waitForMessage((m) => m.type === 'standings');

    // Pro sends progress with > 500 path points to verify REST paths downsampling
    const pts = Array.from({ length: 650 }, (_, idx) => ({
      lat: 12.97 + idx * 0.0001,
      lng: 77.59 + idx * 0.0001,
      t: Date.now() + idx,
    }));
    await redisService.appendMemberPathPoints(roomId, proMemberId, pts);

    proWs.ws.send(JSON.stringify({ type: 'progress', distance_m: 300, t: Date.now() }));
    await new Promise((r) => setTimeout(r, 1100));
    stdWs.ws.send(JSON.stringify({ type: 'progress', distance_m: 320, t: Date.now() }));

    const standingsForPro = await proWs.waitForMessage((m) => {
      if (m.type !== 'standings' || !Array.isArray(m.runners)) return false;
      const r2 = (m.runners as Array<{ runner_id: string; distance_m: number }>).find(
        (x) => x.runner_id === stdMemberId,
      );
      return r2?.distance_m === 320;
    });
    expect(standingsForPro.me_runner_id).toBe(proMemberId);
    const runnersList = standingsForPro.runners as Array<Record<string, unknown>>;
    expect(runnersList[0]).toMatchObject({
      runner_id: stdMemberId,
      rank: 1,
      gap_to_me_m: 20,
      status: 'active',
    });
    expect(runnersList[1]).toMatchObject({
      runner_id: proMemberId,
      rank: 2,
      gap_to_me_m: 0,
      status: 'active',
    });

    // Check GET /v1/rooms/:id/paths gating (non-Pro -> 403 PRO_REQUIRED, non-member -> 403, Pro -> downsampled <= 500)
    const nonProPaths = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/paths`)
      .set('Authorization', `Bearer ${stdJwt}`)
      .expect(403);
    expect(nonProPaths.body.error.code).toBe('PRO_REQUIRED');

    await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/paths`)
      .set('Authorization', `Bearer ${outsiderJwt}`)
      .expect(403);

    const proPaths = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/paths`)
      .set('Authorization', `Bearer ${proJwt}`)
      .expect(200);
    expect(proPaths.body.data.max_points_per_runner).toBe(500);
    const proPathEntry = (
      proPaths.body.data.runners as Array<{ runner_id: string; points: unknown[] }>
    ).find((r) => r.runner_id === proMemberId);
    expect(proPathEntry?.points.length).toBe(500);

    // Disconnect stdWs -> standings broadcasts 'disconnected'; reconnect -> 'active'
    await stdWs.close();
    const discStandings = await proWs.waitForMessage((m) => {
      if (m.type !== 'standings' || !Array.isArray(m.runners)) return false;
      const r2 = (m.runners as Array<{ runner_id: string; status: string }>).find(
        (x) => x.runner_id === stdMemberId,
      );
      return r2?.status === 'disconnected';
    });
    expect(discStandings).toBeDefined();

    const stdReconnWs = connectBufferedWs(`${wsBase}/rooms/${roomId}?token=${stdJwt}`);
    await stdReconnWs.waitForOpen();
    const reconStandings = await proWs.waitForMessage((m) => {
      if (m.type !== 'standings' || !Array.isArray(m.runners)) return false;
      if (Number(m.version ?? 0) <= Number(discStandings.version ?? 0)) return false;
      const r2 = (m.runners as Array<{ runner_id: string; status: string }>).find(
        (x) => x.runner_id === stdMemberId,
      );
      return r2?.status === 'active';
    });
    expect(reconStandings).toBeDefined();

    // Runner 3 leaves mid-race: if activity-service fails, leave reports retryable failure; retry saves partial activity & idempotency holds
    failNextRoomPartial = true;
    const leave1 = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/leave`)
      .set('Authorization', `Bearer ${leaverJwt}`)
      .send({ distance_m: 1450, duration_s: 420 })
      .expect(200);
    expect(leave1.body.data).toMatchObject({
      left: true,
      already_left: false,
      distance_m: 1450,
      activity_id: null,
      partial_save_status: 'failed',
      partial_save_error: {
        code: 'SERVICE_UNAVAILABLE',
        retryable: true,
      },
    });

    const callsBeforeRetry = partialCalls.length;
    const leave2 = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/leave`)
      .set('Authorization', `Bearer ${leaverJwt}`)
      .send({ distance_m: 1450, duration_s: 420 })
      .expect(200);
    expect(leave2.body.data).toMatchObject({
      left: true,
      already_left: true,
      distance_m: 1450,
      partial_save_status: 'saved',
      partial_save_error: null,
    });
    expect(leave2.body.data.activity_id).toMatch(/^a_partial_/);
    expect(partialCalls.length).toBe(callsBeforeRetry + 1);

    const leave3 = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/leave`)
      .set('Authorization', `Bearer ${leaverJwt}`)
      .send({ distance_m: 1450, duration_s: 420 })
      .expect(200);
    expect(leave3.body.data).toMatchObject({
      left: true,
      already_left: true,
      activity_id: leave2.body.data.activity_id,
      distance_m: 1450,
      partial_save_status: 'saved',
      partial_save_error: null,
    });
    expect(partialCalls.length).toBe(callsBeforeRetry + 1);

    // Results while race is still running -> pending, non-member -> 403
    await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${outsiderJwt}`)
      .expect(403);

    const pendingRes = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${proJwt}`)
      .expect(200);
    expect(pendingRes.body.data.status).toBe('pending');
    expect(pendingRes.body.data.still_running).toBe(2);

    // Pro finishes without activity_id first ('saving') with Idempotency-Key -> replays cleanly
    const finSaving = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${proJwt}`)
      .set('Idempotency-Key', 'fin-key-pro-1')
      .send({ distance_m: 5000, duration_s: 1200 })
      .expect(200);
    expect(finSaving.body.data).toMatchObject({
      status: 'saving',
      activity_id: null,
      results_ready: false,
    });
    const finSavingReplay = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${proJwt}`)
      .set('Idempotency-Key', 'fin-key-pro-1')
      .send({ distance_m: 5000, duration_s: 1200 })
      .expect(200);
    expect(finSavingReplay.body.data).toMatchObject({ status: 'saving', results_ready: false });

    // Wait > 1s and attach verified activity_id for Pro: original finish_s must be preserved
    await new Promise((r) => setTimeout(r, 1100));
    activityStatusMap.set('a_pro_verified_1', 'verified');
    const finAttach = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${proJwt}`)
      .set('Idempotency-Key', 'fin-key-pro-2')
      .send({ activity_id: 'a_pro_verified_1', distance_m: 5000, duration_s: 1200 })
      .expect(200);
    expect(finAttach.body.data).toMatchObject({
      status: 'finished',
      activity_id: 'a_pro_verified_1',
      finish_s: finSaving.body.data.finish_s,
      results_ready: false,
    });

    // Runner 2 finishes with unverified activity -> race ends & emits race.ended { reason: 'all_finished' }
    activityStatusMap.set('a_std_pending_2', 'pending');
    const finStd = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${stdJwt}`)
      .set('Idempotency-Key', 'fin-key-std-1')
      .send({ activity_id: 'a_std_pending_2', distance_m: 5000, duration_s: 1250 })
      .expect(200);
    expect(finStd.body.data).toMatchObject({
      status: 'finished',
      activity_id: 'a_std_pending_2',
      results_ready: true,
    });

    // Retrying finish with the SAME Idempotency-Key returns the identical response and does NOT finish twice
    const finStdReplay = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${stdJwt}`)
      .set('Idempotency-Key', 'fin-key-std-1')
      .send({ activity_id: 'a_std_pending_2', distance_m: 5000, duration_s: 1250 })
      .expect(200);
    expect(finStdReplay.body.data).toEqual(finStd.body.data);

    // Same Idempotency-Key with different payload must conflict cleanly (409)
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${stdJwt}`)
      .set('Idempotency-Key', 'fin-key-std-1')
      .send({ activity_id: 'a_std_pending_2', distance_m: 5100, duration_s: 1250 })
      .expect(409);

    const finishEventsCount = await prisma.roomEvent.count({
      where: { room_id: roomId, type: 'finished' },
    });
    expect(finishEventsCount).toBe(1);

    const allOutbox = await prisma.outbox.findMany({ where: { topic: 'race.finished' } });
    const roomOutboxEvents = allOutbox.filter(
      (ev) =>
        ((ev.payload as Record<string, unknown>)['payload'] as Record<string, unknown>)[
          'room_id'
        ] === roomId,
    );
    expect(roomOutboxEvents).toHaveLength(1);
    const outboxResults = (
      (roomOutboxEvents[0].payload as Record<string, unknown>)['payload'] as Record<string, unknown>
    )['results'] as Array<{ subject_id: string }>;
    expect(outboxResults.map((r) => r.subject_id).sort()).toEqual(['u_lr_1', 'u_lr_2']);
    expect(outboxResults.some((r) => r.subject_id === 'u_lr_3')).toBe(false);

    // Leaver can read final GET /results after the room finishes and keeps status='left', can_share=false
    const leaverResults = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${leaverJwt}`)
      .expect(200);
    expect(leaverResults.body.data).toMatchObject({
      status: 'ready',
      me: {
        activity_id: leave2.body.data.activity_id,
        can_share: false,
      },
    });
    const leaverSelfRow = (
      leaverResults.body.data.runners as Array<{ is_me: boolean; status: string }>
    ).find((r) => r.is_me);
    expect(leaverSelfRow?.status).toBe('left');

    const raceEnded = await proWs.waitForMessage((m) => m.type === 'race.ended');
    expect(raceEnded.reason).toBe('all_finished');

    // Check monotonic version ordering on received WS frames that carry version
    const versions = proWs.messages
      .filter((m) => typeof m.version === 'number')
      .map((m) => Number(m.version));
    for (let i = 1; i < versions.length; i++) {
      expect(versions[i]).toBeGreaterThanOrEqual(versions[i - 1]);
    }

    // Final results: can_share is true for Pro (verified) and false for stdRunner (pending)
    const finalProResults = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${proJwt}`)
      .expect(200);
    expect(finalProResults.body.data).toMatchObject({
      room_id: roomId,
      race_type: 'distance',
      target: 5,
      unit: 'km',
      slots: 3,
      status: 'ready',
      ranked_by: 'time',
      rematch_prefill: { race_type: 'distance', target: 5, slots: 3 },
      me: { activity_id: 'a_pro_verified_1', can_share: true },
    });
    expect(finalProResults.body.data.podium_ids).toHaveLength(2);
    const leftEntry = (
      finalProResults.body.data.runners as Array<{ runner_id: string; status: string }>
    ).find((r) => r.runner_id === leaverMemberId);
    expect(leftEntry?.status).toBe('left');

    const finalStdResults = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${stdJwt}`)
      .expect(200);
    expect(finalStdResults.body.data.me.can_share).toBe(false);

    // Deleting Pro's verified activity (activity-service returns 404) flips can_share to false and disqualifies
    activityStatusMap.delete('a_pro_verified_1');
    const afterDeleteProResults = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${proJwt}`)
      .expect(200);
    expect(afterDeleteProResults.body.data.me).toMatchObject({
      activity_id: 'a_pro_verified_1',
      verification_state: 'disqualified',
      rank: null,
      can_share: false,
    });

    await Promise.all([proWs.close(), stdReconnWs.close()]);
  });

  it('handles timed race rankings, results_only no-positions progress_ack, NOT_AVAILABLE on paths, and config timeout finalization', async () => {
    const hostJwt = await signJwt('u_lr_t1', 'user', true);
    const guestJwt = await signJwt('g_lr_t2', 'guest', false);

    // 1. Results-only timed room: verify GET /paths -> 403 NOT_AVAILABLE and WS progress_ack hides others
    const cRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'create-lr-room-2')
      .send({
        race_type: 'timed',
        target: 10,
        slots: 2,
        host_name: 'TimedHost',
        accept_notice_version: '1',
      })
      .expect(201);
    const timedRoomId = cRes.body.data.room_id as string;
    const timedCode = cRes.body.data.code as string;

    await request(app.getHttpServer())
      .post(`/v1/rooms/${timedCode}/join`)
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ runner_name: 'GuestTimed', accept_notice_version: '1' })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/v1/rooms/${timedRoomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);

    await prisma.room.update({
      where: { id: timedRoomId },
      data: { status: 'live', go_at: new Date(Date.now() - 300_000) },
    });

    const pathsNotAvail = await request(app.getHttpServer())
      .get(`/v1/rooms/${timedRoomId}/paths`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(403);
    expect(pathsNotAvail.body.error.code).toBe('NOT_AVAILABLE');

    const hostWs = connectBufferedWs(`${wsBase}/rooms/${timedRoomId}?token=${hostJwt}`);
    await hostWs.waitForOpen();
    const ack = await hostWs.waitForMessage((m) => m.type === 'progress_ack');
    expect(ack.live_positions_mode).toBe('results_only');
    expect(ack.runners).toEqual([]);
    expect(typeof ack.progress_pct).toBe('number');
    expect(hostWs.messages.some((m) => m.type === 'standings')).toBe(false);

    // Expire timed race -> finalizeElapsedTimedRooms -> ranked_by === 'distance'
    await prisma.room.update({
      where: { id: timedRoomId },
      data: { go_at: new Date(Date.now() - 700_000) },
    });
    const finCount = await roomsService.finalizeElapsedTimedRooms(new Date());
    expect(finCount).toBeGreaterThanOrEqual(1);

    const timedResults = await request(app.getHttpServer())
      .get(`/v1/rooms/${timedRoomId}/results`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);
    expect(timedResults.body.data.status).toBe('ready');
    expect(timedResults.body.data.ranked_by).toBe('distance');

    await hostWs.close();

    // 2. Config-driven distance timeout: update race_timeout_s to 60s and ensure expired distance race closes with reason='timeout'
    await prisma.roomConfigRecord.update({
      where: { key: 'default' },
      data: {
        config: {
          ...((await prisma.roomConfigRecord.findUniqueOrThrow({ where: { key: 'default' } }))
            .config as Record<string, unknown>),
          race_timeout_s: 60,
        },
      },
    });
    roomConfigService.invalidateCache();
    const host2Jwt = await signJwt('u_lr_timeout_1', 'user', true);
    const peer2Jwt = await signJwt('u_lr_timeout_2', 'user', false);
    const dRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${host2Jwt}`)
      .set('Idempotency-Key', 'create-lr-room-timeout')
      .send({
        race_type: 'distance',
        target: 5,
        slots: 2,
        host_name: 'TimeoutHost',
        accept_notice_version: '1',
      })
      .expect(201);
    const dRoomId = dRes.body.data.room_id as string;
    await request(app.getHttpServer())
      .post(`/v1/rooms/${dRes.body.data.code}/join`)
      .set('Authorization', `Bearer ${peer2Jwt}`)
      .send({ runner_name: 'TimeoutPeer', accept_notice_version: '1' })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/v1/rooms/${dRoomId}/start`)
      .set('Authorization', `Bearer ${host2Jwt}`)
      .expect(200);

    await prisma.room.update({
      where: { id: dRoomId },
      data: { status: 'live', go_at: new Date(Date.now() - 120_000) },
    });
    const beforeFinalize = await prisma.room.findUniqueOrThrow({ where: { id: dRoomId } });
    const cfgAfter = await roomConfigService.getSettings(true);
    const timedOutCount = await roomsService.finalizeElapsedTimedRooms(new Date());
    const closedRow = await prisma.room.findUniqueOrThrow({ where: { id: dRoomId } });
    expect({
      timedOutCount,
      raceTimeoutS: cfgAfter.race_timeout_s,
      beforeStatus: beforeFinalize.status,
      afterStatus: closedRow.status,
      closedReason: closedRow.closed_reason,
    }).toEqual({
      timedOutCount: 1,
      raceTimeoutS: 60,
      beforeStatus: 'live',
      afterStatus: 'finished',
      closedReason: 'timeout',
    });

    // Runner who never pressed finish before timeout can upload & attach activity_id post-timeout
    activityStatusMap.set('a_timeout_host_verified', 'verified');
    const postTimeoutFinish = await request(app.getHttpServer())
      .post(`/v1/rooms/${dRoomId}/finish`)
      .set('Authorization', `Bearer ${host2Jwt}`)
      .set('Idempotency-Key', 'fin-timeout-attach-1')
      .send({ activity_id: 'a_timeout_host_verified', distance_m: 4200, duration_s: 120 })
      .expect(200);
    expect(postTimeoutFinish.body.data).toMatchObject({
      status: 'finished',
      activity_id: 'a_timeout_host_verified',
      results_ready: true,
      finish_s: null,
    });

    const postTimeoutResults = await request(app.getHttpServer())
      .get(`/v1/rooms/${dRoomId}/results`)
      .set('Authorization', `Bearer ${host2Jwt}`)
      .expect(200);
    expect(postTimeoutResults.body.data).toMatchObject({
      status: 'ready',
      me: {
        activity_id: 'a_timeout_host_verified',
        can_share: true,
      },
    });
  });

  it('waits configurable grace period when connected runners finish distance race, marks silent runner DNF, and accepts verified late upload', async () => {
    const hostJwt = await signJwt('u_grace_host', 'user');
    const runnerJwt = await signJwt('u_grace_runner', 'user');

    await roomConfigService.updateAdminConfig(
      { disconnect_finish_grace_s: 2, race_timeout_s: 3600 },
      'it_grace_admin',
    );

    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'create-grace-room-1')
      .send({
        race_type: 'distance',
        target: 5,
        slots: 2,
        host_name: 'GraceHost',
        accept_notice_version: '1',
      })
      .expect(201);
    const { room_id: roomId, code } = createRes.body.data;

    await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${runnerJwt}`)
      .send({ runner_name: 'GraceLate', accept_notice_version: '1' })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);

    await prisma.room.update({
      where: { id: roomId },
      data: { status: 'live', go_at: new Date(Date.now() - 120_000) },
    });
    // Runner disconnected while host remained connected
    await prisma.member.updateMany({
      where: { room_id: roomId, subject_id: 'u_grace_runner' },
      data: { connected: false, disconnected_at: new Date() },
    });

    activityStatusMap.set('a_grace_host_1', 'verified');
    const hostFin = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .set('Idempotency-Key', 'grace-host-fin-1')
      .send({ activity_id: 'a_grace_host_1', distance_m: 5000, duration_s: 120 })
      .expect(200);
    // Still pending during grace window
    expect(hostFin.body.data.results_ready).toBe(false);

    // Force grace deadline slightly past and finalize
    await prisma.room.update({
      where: { id: roomId },
      data: { finish_grace_until: new Date(Date.now() - 1000) },
    });
    await roomsService.finalizeElapsedTimedRooms(new Date());

    const dnfResults = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${runnerJwt}`)
      .expect(200);
    expect(dnfResults.body.data.status).toBe('ready');
    const lateRunnerRow = dnfResults.body.data.runners.find((r: { is_me: boolean }) => r.is_me);
    expect(lateRunnerRow.status).toBe('dnf');

    // Late upload with distance >= 5000m and verified updates DNF -> rank 1 finisher
    activityStatusMap.set('a_grace_runner_late', 'verified');
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/finish`)
      .set('Authorization', `Bearer ${runnerJwt}`)
      .set('Idempotency-Key', 'grace-runner-late-1')
      .send({ activity_id: 'a_grace_runner_late', distance_m: 5000, duration_s: 90 })
      .expect(200);

    const updatedResults = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}/results`)
      .set('Authorization', `Bearer ${runnerJwt}`)
      .expect(200);
    const afterLateRow = updatedResults.body.data.runners.find((r: { is_me: boolean }) => r.is_me);
    expect(afterLateRow.status).toBe('finished');
    expect(afterLateRow.rank).toBe(1);
    expect(updatedResults.body.data.me.can_share).toBe(true);
  });
});
