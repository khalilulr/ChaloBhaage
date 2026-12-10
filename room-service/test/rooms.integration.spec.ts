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
import { configureApp } from '../src/app.setup';
import { ErrorCode } from '../src/common/errors/error-codes';
import type { PrismaService } from '../src/prisma/prisma.service';
import { RedisService, roomStateKey } from '../src/redis/redis.service';

type WithStartupTimeout<T> = T & { withStartupTimeout(timeoutMs: number): T };
type StoppableContainer = { stop(): Promise<unknown> };

jest.setTimeout(180_000);

describe('Rooms REST API Integration (PostgreSQL + Redis)', () => {
  let pgContainer: StartedPostgreSqlContainer & StoppableContainer;
  let redisContainer: StartedRedisContainer & StoppableContainer;
  let jwksServer: http.Server;
  let identityServer: http.Server;
  let app: INestApplication;
  let prisma: PrismaService;
  let redisService: RedisService;
  let privateKey: jose.KeyLike;
  let guestCounter = 0;

  const originalEnv = { ...process.env };

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    console.log('[integration] Generating test RS256 keypair and starting JWKS/Identity stubs...');
    const keyPair = await jose.generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const jwk = await jose.exportJWK(keyPair.publicKey);
    const jwksJson = JSON.stringify({
      keys: [{ ...jwk, kid: 'test-key-1', use: 'sig', alg: 'RS256' }],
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

    identityServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/guests') {
        let body = '';
        req.on('data', (chunk) => {
          body += String(chunk);
        });
        req.on('end', async () => {
          const parsed = JSON.parse(body || '{}') as { device_id?: string };
          if (!parsed.device_id || parsed.device_id.length < 8) {
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: null, error: { code: 'VALIDATION_FAILED' } }));
            return;
          }
          guestCounter += 1;
          const guestId = `g_stub_${guestCounter}`;
          const accessToken = await signJwt(guestId, 'guest', false);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: {
                guest_id: guestId,
                access_token: accessToken,
                refresh_token: `rt_${guestCounter}`,
                expires_at: new Date(Date.now() + 86_400_000).toISOString(),
              },
              error: null,
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => identityServer.listen(0, '127.0.0.1', resolve));
    const identityAddr = identityServer.address() as { port: number };
    const identityUrl = `http://127.0.0.1:${identityAddr.port}`;

    console.log('[integration] Starting PostgreSQL container (postgres:16-alpine)...');
    pgContainer = (await (
      new PostgreSqlContainer('postgres:16-alpine') as WithStartupTimeout<PostgreSqlContainer>
    )
      .withStartupTimeout(120_000)
      .start()) as StartedPostgreSqlContainer & StoppableContainer;
    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;

    console.log('[integration] Starting Redis container (redis:7-alpine)...');
    redisContainer = (await (
      new RedisContainer('redis:7-alpine') as WithStartupTimeout<RedisContainer>
    )
      .withStartupTimeout(120_000)
      .start()) as StartedRedisContainer & StoppableContainer;
    const redisUrl = redisContainer.getConnectionUrl();

    console.log('[integration] Applying Prisma migrations...');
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
    process.env.IDENTITY_URL = identityUrl;
    process.env.IDENTITY_TIMEOUT_MS = '5000';
    process.env.INTERNAL_API_TOKEN = 'integration-internal-token-12345';
    process.env.PUBLIC_BASE_URL = 'https://chalobhaage.test';
    process.env.ROOM_NOTICE_VERSION = '1';
    process.env.ROOM_NOTICE_LINES = 'Share live progress.|Be respectful.';

    console.log('[integration] Booting NestJS AppModule...');
    const { AppModule } = await import('../src/app.module');
    const { PrismaService: PrismaServiceClass } = await import('../src/prisma/prisma.service');
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaServiceClass);
    redisService = app.get(RedisService);
    console.log('[integration] Test environment ready.');
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer?.close(() => resolve()));
    await new Promise<void>((resolve) => identityServer?.close(() => resolve()));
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

  it('prevents guests from creating rooms with ACCOUNT_REQUIRED (403)', async () => {
    const guestJwt = await signJwt('g_creator', 'guest');
    const res = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ mode: 'distance', target_value: 5000, slots: 4 })
      .expect(403);

    expect(res.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);
  });

  it('creates a room, exposes public by-code summary with no member data, and isolates room reads to members (404 for others)', async () => {
    const hostJwt = await signJwt('u_host_1', 'user', true);
    const outsiderJwt = await signJwt('u_outsider_1', 'user', false);

    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 5000, slots: 4, host_name: 'Aarav' })
      .expect(201);

    const created = createRes.body.data;
    expect(created.room_id).toMatch(/^rm_/);
    expect(created.code).toHaveLength(8);
    expect(created.link).toBe(`https://chalobhaage.test/r/${created.code}`);
    expect(created.status).toBe('lobby');
    expect(created.member_id).toMatch(/^mb_/);

    // Redis state initialized
    const cachedRaw = await redisService.getClient().get(roomStateKey(created.room_id));
    expect(cachedRaw).not.toBeNull();

    // Public by-code endpoint (no auth, no member data)
    const byCodeRes = await request(app.getHttpServer())
      .get(`/v1/rooms/by-code/${created.code.toLowerCase()}`)
      .expect(200);

    expect(byCodeRes.body.data).toEqual({
      mode: 'distance',
      target_value: 5000,
      slots: 4,
      joined: 1,
      host_name: 'Aarav',
      status: 'lobby',
      notice: {
        version: '1',
        lines: ['Share live progress.', 'Be respectful.'],
      },
    });
    expect(byCodeRes.body.data.members).toBeUndefined();
    expect(byCodeRes.body.data.host_member_id).toBeUndefined();

    // Non-member receives 404 on GET /v1/rooms/:id
    await request(app.getHttpServer())
      .get(`/v1/rooms/${created.room_id}`)
      .set('Authorization', `Bearer ${outsiderJwt}`)
      .expect(404);

    // Host receives full lobby view
    const roomRes = await request(app.getHttpServer())
      .get(`/v1/rooms/${created.room_id}`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);

    expect(roomRes.body.data.joined).toBe(1);
    expect(roomRes.body.data.slots).toBe(4);
    expect(roomRes.body.data.can_start).toBe(false);
    expect(roomRes.body.data.live_mode_if_started_now).toBe('live');
    expect(roomRes.body.data.guest_count).toBe(0);
    expect(roomRes.body.data.members).toHaveLength(1);
    expect(roomRes.body.data.waiting_slots).toEqual([
      { state: 'waiting' },
      { state: 'waiting' },
      { state: 'waiting' },
    ]);
  });

  it('supports join without a token via stub identity HTTP server and sets live_mode to results_only when a guest is present', async () => {
    const hostJwt = await signJwt('u_host_2', 'user');
    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'timed', target_value: 600, slots: 2, host_name: 'HostUser' })
      .expect(201);

    const { room_id: roomId, code } = createRes.body.data;

    // Notice not accepted -> 422 NOTICE_NOT_ACCEPTED
    const badNotice = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .send({ name: 'GuestRunner', accepted_notice_version: '0' })
      .expect(422);
    expect(badNotice.body.error.code).toBe(ErrorCode.NOTICE_NOT_ACCEPTED);

    // Join without token -> calls stub /v1/guests and returns guest_token
    const joinRes = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .send({ name: 'GuestRunner', accepted_notice_version: '1' })
      .expect(200);

    expect(joinRes.body.data.is_guest).toBe(true);
    expect(joinRes.body.data.guest_token).toBeTruthy();
    expect(joinRes.body.data.can_start).toBe(true);

    // Guest can read room with returned guest_token
    const roomView = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${joinRes.body.data.guest_token}`)
      .expect(200);

    expect(roomView.body.data.guest_count).toBe(1);
    expect(roomView.body.data.live_mode_if_started_now).toBe('results_only');

    // Start fixes live_mode as results_only
    const startRes = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);

    expect(startRes.body.data.status).toBe('countdown');
    expect(startRes.body.data.live_mode).toBe('results_only');
    expect(startRes.body.data.server_time).toBeTruthy();
    expect(startRes.body.data.go_at).toBeTruthy();
  });

  it('allows only one winner when two simultaneous joins race for the last slot', async () => {
    const hostJwt = await signJwt('u_host_race', 'user');
    const runner1Jwt = await signJwt('u_runner_r1', 'user');
    const runner2Jwt = await signJwt('u_runner_r2', 'user');

    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 2000, slots: 2, host_name: 'Host' })
      .expect(201);

    const { room_id: roomId, code } = createRes.body.data;

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/v1/rooms/${code}/join`)
        .set('Authorization', `Bearer ${runner1Jwt}`)
        .send({ name: 'RunnerOne', accepted_notice_version: '1' }),
      request(app.getHttpServer())
        .post(`/v1/rooms/${code}/join`)
        .set('Authorization', `Bearer ${runner2Jwt}`)
        .send({ name: 'RunnerTwo', accepted_notice_version: '1' }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const loser = r1.status === 409 ? r1 : r2;
    expect(loser.body.error.code).toBe(ErrorCode.ROOM_FULL);

    const activeCount = await prisma.member.count({
      where: { room_id: roomId, left_at: null, removed: false },
    });
    expect(activeCount).toBe(2);
  });

  it('enforces case-insensitive name collisions, host actions (slots, remove, leave handover), and start rules', async () => {
    const hostJwt = await signJwt('u_host_a', 'user');
    const guestJwt = await signJwt('g_guest_b', 'guest');
    const userEarlyJwt = await signJwt('u_user_c', 'user');
    const userLateJwt = await signJwt('u_user_d', 'user');

    const createRes = await request(app.getHttpServer())
      .post('/v1/rooms')
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ mode: 'distance', target_value: 3000, slots: 4, host_name: 'Alpha' })
      .expect(201);
    const { room_id: roomId, code, member_id: hostMemberId } = createRes.body.data;

    // Name collision (case-insensitive)
    const nameCollision = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${userEarlyJwt}`)
      .send({ name: 'alpha', accepted_notice_version: '1' })
      .expect(409);
    expect(nameCollision.body.error.code).toBe(ErrorCode.NAME_TAKEN);

    // Guest joins, then signed-in users join
    const guestJoin = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ name: 'Guest1', accepted_notice_version: '1' })
      .expect(200);
    const guestMemberId = guestJoin.body.data.member_id;

    const earlyJoin = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${userEarlyJwt}`)
      .send({ name: 'Beta', accepted_notice_version: '1' })
      .expect(200);
    const earlyMemberId = earlyJoin.body.data.member_id;

    // Cannot start while not full (3 of 4)
    const earlyStart = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(409);
    expect(earlyStart.body.error.code).toBe(ErrorCode.ROOM_NOT_FULL);

    // Non-host cannot lower slots or start
    await request(app.getHttpServer())
      .patch(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${userEarlyJwt}`)
      .send({ slots: 3 })
      .expect(403);

    // Host cannot lower slots below joined (3)
    const belowJoined = await request(app.getHttpServer())
      .patch(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ slots: 2 })
      .expect(409);
    expect(belowJoined.body.error.code).toBe(ErrorCode.SLOTS_BELOW_JOINED);

    // Host cannot remove self
    const removeSelf = await request(app.getHttpServer())
      .delete(`/v1/rooms/${roomId}/members/${hostMemberId}`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(422);
    expect(removeSelf.body.error.code).toBe(ErrorCode.CANNOT_REMOVE_SELF);

    // Host removes guest; remaining active members: Alpha (host), Beta (early signed-in)
    await request(app.getHttpServer())
      .delete(`/v1/rooms/${roomId}/members/${guestMemberId}`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);

    // Removed guest gets 404 on room read
    await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(404);

    // Late user joins -> active: Alpha, Beta, Gamma (3/4)
    await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${userLateJwt}`)
      .send({ name: 'Gamma', accepted_notice_version: '1' })
      .expect(200);

    // Host leaves -> Beta (earliest signed-in user) becomes host
    const leaveRes = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/leave`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(200);
    expect(leaveRes.body.data.host_member_id).toBe(earlyMemberId);

    // Old host gets 404 reading lobby after leaving
    await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .expect(404);

    // New host Beta lowers slots to 2 (equals joined=2) -> can_start = true
    const patchRes = await request(app.getHttpServer())
      .patch(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${userEarlyJwt}`)
      .send({ slots: 2 })
      .expect(200);
    expect(patchRes.body.data.can_start).toBe(true);

    // Non-host Gamma cannot start
    await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${userLateJwt}`)
      .expect(403);

    // Host Beta starts -> live_mode = live (all signed-in users)
    const startRes = await request(app.getHttpServer())
      .post(`/v1/rooms/${roomId}/start`)
      .set('Authorization', `Bearer ${userEarlyJwt}`)
      .expect(200);
    expect(startRes.body.data.status).toBe('countdown');
    expect(startRes.body.data.live_mode).toBe('live');

    // Join after start fails with ROOM_LOCKED
    const lockedJoin = await request(app.getHttpServer())
      .post(`/v1/rooms/${code}/join`)
      .set('Authorization', `Bearer ${hostJwt}`)
      .send({ name: 'Alpha2', accepted_notice_version: '1' })
      .expect(409);
    expect(lockedJoin.body.error.code).toBe(ErrorCode.ROOM_LOCKED);

    // Simulate go_at elapsed in DB -> clock derivation moves room to live on read
    await prisma.room.update({
      where: { id: roomId },
      data: { go_at: new Date(Date.now() - 1000) },
    });
    const liveRead = await request(app.getHttpServer())
      .get(`/v1/rooms/${roomId}`)
      .set('Authorization', `Bearer ${userEarlyJwt}`)
      .expect(200);
    expect(liveRead.body.data.status).toBe('live');
  });
});
