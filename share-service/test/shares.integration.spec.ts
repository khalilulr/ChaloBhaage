if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import * as path from 'node:path';
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import * as jose from 'jose';
import request from 'supertest';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { ErrorCode } from '../src/common/errors/error-codes';
import { CardRenderError, encodePolyline } from '../src/domain';
import { CardRendererService } from '../src/modules/shares/card-renderer.service';
import { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(180_000);

const SAMPLE_POLYLINE = encodePolyline([
  { lat: 28.6139, lng: 77.209 },
  { lat: 28.6175, lng: 77.2121 },
  { lat: 28.6202, lng: 77.2153 },
]);

const BUCKET = 'chalobhaage-cards';

describe('Share Service API & Events Integration (PostgreSQL + MinIO + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let minioContainer: StartedTestContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let s3Client: S3Client;
  let jwksServer: http.Server;
  let activityServer: http.Server;
  let roomServer: http.Server;
  let walletServer: http.Server;
  let app: INestApplication;
  let prisma: PrismaService;
  let cardRenderer: CardRendererService;
  let privateKey: jose.KeyLike;
  const walletOwnedItems = new Map<string, string[]>([['u_alice', ['theme_dusk']]]);

  const originalEnv = { ...process.env };
  const internalToken = 'share-integration-internal-token-12345';

  async function listBucketKeys(): Promise<string[]> {
    const res = await s3Client.send(new ListObjectsV2Command({ Bucket: BUCKET }));
    return (res.Contents ?? []).map((o) => o.Key ?? '').filter(Boolean);
  }

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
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

    activityServer = http.createServer((req, res) => {
      if (req.headers['x-internal-token'] !== internalToken) {
        res.writeHead(401);
        res.end();
        return;
      }
      const activities: Record<string, unknown> = {
        '/internal/activities/a_verified': {
          data: {
            id: 'a_verified',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'verified',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1500,
            computed_distance_m: 5120,
            avg_pace_s_per_km: 293,
            coins_awarded: 40,
            route_polyline: SAMPLE_POLYLINE,
          },
          error: null,
        },
        '/internal/activities/a_long_verified': {
          data: {
            id: 'a_long_verified',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'verified',
            started_at: '2026-12-10T05:34:56.000Z',
            duration_s: 1500,
            computed_distance_m: 5120,
            avg_pace_s_per_km: 293,
            coins_awarded: 40,
            route_polyline: encodePolyline(
              Array.from({ length: 16 }, (_, i) => ({
                lat: 28.6139 + i * 0.0007,
                lng: 77.209 + Math.sin(i * 0.3) * 0.0007 + i * 0.0003,
              })),
            ),
            title: 'Morning 28.6139, 77.2090 u_alice Run',
          },
          error: null,
        },
        '/internal/activities/a_other_owner': {
          data: {
            id: 'a_other_owner',
            owner_id: 'u_bob',
            owner_type: 'user',
            type: 'run',
            status: 'verified',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1200,
          },
          error: null,
        },
        '/internal/activities/a_unverified': {
          data: {
            id: 'a_unverified',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'pending',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1200,
          },
          error: null,
        },
        '/internal/activities/a_deleted': {
          data: {
            id: 'a_deleted',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'verified',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1200,
            deleted_at: '2026-12-10T06:00:00.000Z',
          },
          error: null,
        },
      };

      const match = req.url ? activities[req.url] : undefined;
      if (match) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(match));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    roomServer = http.createServer((req, res) => {
      if (req.headers['x-internal-token'] !== internalToken) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === '/internal/rooms/r_finished/results') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              room_id: 'r_finished',
              mode: 'distance',
              status: 'finished',
              title: 'Sunday 5K',
              finished_at: '2026-12-10T06:00:00.000Z',
              route_polyline: SAMPLE_POLYLINE,
              results: [
                {
                  member_id: 'm_1',
                  subject_id: 'u_alice',
                  subject_type: 'user',
                  name: 'Alice',
                  rank: 1,
                  distance_m: 5000,
                  finish_s: 1210,
                  tied: false,
                  coins_awarded: 60,
                  activity_status: 'verified',
                  verification_state: 'verified',
                },
                {
                  member_id: 'm_2',
                  subject_id: 'u_bob',
                  subject_type: 'user',
                  name: 'Bob',
                  rank: 2,
                  distance_m: 5000,
                  finish_s: 1245,
                  tied: false,
                  activity_status: 'verified',
                  verification_state: 'verified',
                },
              ],
            },
            error: null,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    walletServer = http.createServer((req, res) => {
      if (req.headers['x-internal-token'] !== internalToken) {
        res.writeHead(401);
        res.end();
        return;
      }
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/internal/shop/items') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              items: [
                {
                  id: 'theme_dusk',
                  name: 'Dusk',
                  category: 'card_theme',
                  price: 150,
                  is_active: true,
                  is_pro_only: false,
                  is_consumable: false,
                  preview: { icon_key: 'card_theme_dusk', colors: ['#2D1B4E', '#F97316'] },
                },
              ],
            },
            error: null,
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/internal/shop/owned') {
        const ownerId = reqUrl.searchParams.get('owner_id') ?? '';
        const owned = walletOwnedItems.get(ownerId) ?? [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              items: owned.map((id) => ({
                item_id: id,
                category: 'card_theme',
                quantity: 1,
                equipped: false,
              })),
            },
            error: null,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await Promise.all([
      new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => activityServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => roomServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => walletServer.listen(0, '127.0.0.1', resolve)),
    ]);

    const jwksPort = (jwksServer.address() as { port: number }).port;
    const activityPort = (activityServer.address() as { port: number }).port;
    const roomPort = (roomServer.address() as { port: number }).port;
    const walletPort = (walletServer.address() as { port: number }).port;

    console.log('[integration] Starting Postgres container...');
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withStartupTimeout(120_000)
      .start();
    console.log('[integration] Postgres container ready.');

    console.log('[integration] Starting MinIO container...');
    minioContainer = await new GenericContainer('cgr.dev/chainguard/minio:latest')
      .withCommand(['server', '/tmp/data'])
      .withEnvironment({
        MINIO_ROOT_USER: 'minioadmin',
        MINIO_ROOT_PASSWORD: 'minioadmin',
      })
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
      .withStartupTimeout(120_000)
      .start();
    console.log('[integration] MinIO container ready.');

    console.log('[integration] Starting RabbitMQ container...');
    rmqContainer = await new RabbitMQContainer('rabbitmq:3.13-management-alpine')
      .withStartupTimeout(120_000)
      .start();
    console.log('[integration] RabbitMQ container ready.');

    const s3Endpoint = `http://${minioContainer.getHost()}:${minioContainer.getMappedPort(9000)}`;
    s3Client = new S3Client({
      region: 'us-east-1',
      endpoint: s3Endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
    });
    await s3Client.send(new CreateBucketCommand({ Bucket: BUCKET }));

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    const serviceRoot = path.resolve(__dirname, '..');

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = dbUrl;
    process.env.RABBITMQ_URL = rmqContainer.getAmqpUrl();
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${jwksPort}/.well-known/jwks.json`;
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.ACTIVITY_URL = `http://127.0.0.1:${activityPort}`;
    process.env.ROOM_URL = `http://127.0.0.1:${roomPort}`;
    process.env.WALLET_URL = `http://127.0.0.1:${walletPort}`;
    process.env.PUBLIC_BASE_URL = 'http://localhost:3007';
    process.env.S3_ENDPOINT = s3Endpoint;
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_BUCKET = BUCKET;
    process.env.S3_ACCESS_KEY = 'minioadmin';
    process.env.S3_SECRET_KEY = 'minioadmin';
    process.env.PURGE_BATCH_SIZE = '2';

    const prismaEntrypoint = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaEntrypoint, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    const { AppModule } = await import('../src/app.module');
    const { configureApp } = await import('../src/app.setup');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaService);
    cardRenderer = app.get(CardRendererService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (s3Client) {
      s3Client.destroy();
    }
    await Promise.all([
      pgContainer?.stop(),
      minioContainer?.stop(),
      rmqContainer?.stop(),
      new Promise<void>((resolve) => jwksServer?.close(() => resolve())),
      new Promise<void>((resolve) => activityServer?.close(() => resolve())),
      new Promise<void>((resolve) => roomServer?.close(() => resolve())),
      new Promise<void>((resolve) => walletServer?.close(() => resolve())),
    ]);
    process.env = originalEnv;
  });

  beforeEach(async () => {
    const { DeleteObjectsCommand } = await import('@aws-sdk/client-s3');
    const keys = await listBucketKeys();
    if (keys.length > 0) {
      await s3Client.send(
        new DeleteObjectsCommand({
          Bucket: BUCKET,
          Delete: { Objects: keys.map((Key) => ({ Key })) },
        }),
      );
    }
    await prisma.share.deleteMany();
    await prisma.processedEvent.deleteMany();
    await prisma.outbox.deleteMany();
  });

  it('refuses guest callers on POST, GET, and DELETE /v1/shares', async () => {
    const guestJwt = await signJwt('g_guest', 'guest');

    const postRes = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ kind: 'run', ref_id: 'a_verified', include: ['route'] });
    expect(postRes.status).toBe(403);
    expect(postRes.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    const getRes = await request(app.getHttpServer())
      .get('/v1/shares')
      .set('Authorization', `Bearer ${guestJwt}`);
    expect(getRes.status).toBe(403);
    expect(getRes.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    const delRes = await request(app.getHttpServer())
      .delete('/v1/shares/sh_1')
      .set('Authorization', `Bearer ${guestJwt}`);
    expect(delRes.status).toBe(403);
    expect(delRes.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);
  });

  it('enforces activity and race ownership/status rules via stub servers', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');
    const charlieJwt = await signJwt('u_charlie', 'user');

    const notOwner = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ kind: 'run', ref_id: 'a_other_owner', include: ['route'] });
    expect(notOwner.status).toBe(404);

    const unverified = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ kind: 'run', ref_id: 'a_unverified', include: ['route'] });
    expect(unverified.status).toBe(422);
    expect(unverified.body.error.code).toBe(ErrorCode.NOT_SHAREABLE);

    const deleted = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ kind: 'run', ref_id: 'a_deleted', include: ['route'] });
    expect(deleted.status).toBe(404);

    const notMember = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${charlieJwt}`)
      .send({ kind: 'race', ref_id: 'r_finished', include: ['podium'] });
    expect(notMember.status).toBe(404);

    expect(await listBucketKeys()).toHaveLength(0);
    expect(await prisma.share.count()).toBe(0);
  });

  it('render-failure-leaves-nothing: returns 502 RENDER_FAILED and leaves no DB row or MinIO object', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');
    const spy = jest
      .spyOn(cardRenderer, 'render')
      .mockRejectedValueOnce(new CardRenderError('sharp render failed'));

    const res = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ kind: 'run', ref_id: 'a_verified', include: ['route', 'pace'] });

    spy.mockRestore();
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe(ErrorCode.RENDER_FAILED);
    expect(await listBucketKeys()).toHaveLength(0);
    expect(await prisma.share.count()).toBe(0);
  });

  it('db-failure-removes-the-object: deletes uploaded MinIO object when DB insert fails', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');
    const spy = jest
      .spyOn(prisma.share, 'create')
      .mockRejectedValueOnce(new Error('Simulated DB insert failure'));

    const res = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ kind: 'run', ref_id: 'a_verified', include: ['pace'] });

    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await listBucketKeys()).toHaveLength(0);
    expect(await prisma.share.count()).toBe(0);
  });

  it('public-HTML-has-no-coordinates: serves OG HTML without lat/lng and streams PNG from MinIO', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');

    const created = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ kind: 'run', ref_id: 'a_verified', include: ['route', 'pace', 'coins'] });

    expect(created.status).toBe(201);
    const { url, image_url } = created.body.data as {
      share_id: string;
      url: string;
      image_url: string;
    };
    const token = url.split('/s/')[1];
    expect(token).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(image_url).toBe(`http://localhost:3007/s/${token}/image.png`);
    expect(await listBucketKeys()).toHaveLength(1);

    const htmlRes = await request(app.getHttpServer()).get(`/s/${token}`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers['content-type']).toContain('text/html');
    expect(htmlRes.text).toContain('property="og:image"');
    expect(htmlRes.text).toContain(image_url);
    expect(htmlRes.text).not.toMatch(/\b(lat|lng|latitude|longitude)\b/i);
    expect(htmlRes.text).not.toMatch(/28\.61|77\.20/);
    expect(htmlRes.text).not.toMatch(/openstreetmap|mapbox|leaflet/i);

    const imgRes = await request(app.getHttpServer()).get(`/s/${token}/image.png`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers['content-type']).toContain('image/png');
    expect(Buffer.isBuffer(imgRes.body)).toBe(true);
    expect((imgRes.body as Buffer).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('revoke-returns-410: deletes MinIO object, is repeatable, and page/image return 410 with noindex and no-store', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');

    const created = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ kind: 'run', ref_id: 'a_verified', include: ['route'] });

    expect(created.status).toBe(201);
    const { share_id, url } = created.body.data as { share_id: string; url: string };
    const token = url.split('/s/')[1];
    expect(await listBucketKeys()).toHaveLength(1);

    const del1 = await request(app.getHttpServer())
      .delete(`/v1/shares/${share_id}`)
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(del1.status).toBe(204);

    const del2 = await request(app.getHttpServer())
      .delete(`/v1/shares/${share_id}`)
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(del2.status).toBe(204);

    expect(await listBucketKeys()).toHaveLength(0);

    const htmlAfter = await request(app.getHttpServer()).get(`/s/${token}`);
    expect(htmlAfter.status).toBe(410);
    expect(htmlAfter.headers['cache-control']).toBe('private, no-store');
    expect(htmlAfter.headers['x-robots-tag']).toContain('noindex');

    const imgAfter = await request(app.getHttpServer()).get(`/s/${token}/image.png`);
    expect(imgAfter.status).toBe(410);
    expect(imgAfter.headers['cache-control']).toBe('private, no-store');
  });

  it('generates unique 10-char tokens across multiple shares', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');
    const tokens = new Set<string>();

    for (let i = 0; i < 5; i++) {
      const res = await request(app.getHttpServer())
        .post('/v1/shares')
        .set('Authorization', `Bearer ${aliceJwt}`)
        .send({ kind: 'race', ref_id: 'r_finished', include: ['podium'] });
      expect(res.status).toBe(201);
      const token = (res.body.data.url as string).split('/s/')[1];
      expect(token).toHaveLength(10);
      tokens.add(token);
    }

    expect(tokens.size).toBe(5);
    const listRes = await request(app.getHttpServer())
      .get('/v1/shares')
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.items).toHaveLength(5);
  });

  it('purge-twice: consumes subject.deleted via RabbitMQ and purges shares and MinIO objects safely on repeat', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');
    for (let i = 0; i < 3; i++) {
      const res = await request(app.getHttpServer())
        .post('/v1/shares')
        .set('Authorization', `Bearer ${aliceJwt}`)
        .send({ kind: 'run', ref_id: 'a_verified', include: ['pace'] });
      expect(res.status).toBe(201);
    }
    expect(await prisma.share.count({ where: { owner_id: 'u_alice' } })).toBe(3);
    expect(await listBucketKeys()).toHaveLength(3);

    const conn = await amqp.connect(rmqContainer.getAmqpUrl());
    const ch = await conn.createConfirmChannel();
    await ch.assertExchange('chalobhaage.events', 'topic', { durable: true });

    const eventPayload = {
      event_id: 'ev_purge_alice_1',
      type: 'subject.deleted',
      version: 1,
      occurred_at: '2026-12-10T10:00:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_purge_1',
      payload: { subject_id: 'u_alice', subject_type: 'user' },
    };

    for (let i = 0; i < 2; i++) {
      await new Promise<void>((resolve, reject) => {
        ch.publish(
          'chalobhaage.events',
          'subject.deleted',
          Buffer.from(JSON.stringify(eventPayload)),
          { persistent: true, contentType: 'application/json' },
          (err) => (err ? reject(err) : resolve()),
        );
      });
    }

    await new Promise<void>((resolve, reject) => {
      ch.publish(
        'chalobhaage.events',
        'subject.deleted',
        Buffer.from(JSON.stringify({ ...eventPayload, event_id: 'ev_purge_alice_2' })),
        { persistent: true, contentType: 'application/json' },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const remaining = await prisma.share.count({ where: { owner_id: 'u_alice' } });
      const processed2 = await prisma.processedEvent.findUnique({
        where: { event_id: 'ev_purge_alice_2' },
      });
      if (remaining === 0 && processed2 !== null) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    await ch.close();
    await conn.close();

    expect(await prisma.share.count({ where: { owner_id: 'u_alice' } })).toBe(0);
    expect(await listBucketKeys()).toHaveLength(0);
    expect(
      await prisma.processedEvent.findUnique({ where: { event_id: 'ev_purge_alice_1' } }),
    ).not.toBeNull();
    expect(
      await prisma.processedEvent.findUnique({ where: { event_id: 'ev_purge_alice_2' } }),
    ).not.toBeNull();
  });

  it('supports /v1/share-cards config, eligibility, create, dedupe, revoke, and appeal.resolved upheld lifecycle', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');

    const cfgRes = await request(app.getHttpServer())
      .get('/v1/share-cards/config')
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(cfgRes.status).toBe(200);
    expect(
      cfgRes.body.data.themes.some(
        (t: { id: string; price: number | null }) => t.id === 'dusk' && t.price === 150,
      ),
    ).toBe(true);

    const eligRes = await request(app.getHttpServer())
      .get('/v1/share-cards/eligibility?activity_id=a_long_verified')
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(eligRes.status).toBe(200);
    expect(eligRes.body.data.eligible).toBe(true);
    expect(eligRes.body.data.preview.date).toBe('2026-12-10');
    expect(JSON.stringify(eligRes.body.data)).not.toContain('u_alice');

    const created = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .set('Idempotency-Key', 'int_sc_1')
      .send({
        activity_id: 'a_long_verified',
        theme_id: 'dusk',
        options: { route: true, pace: true, coins: true, podium: false },
      });
    expect(created.status).toBe(201);
    const cardToken = (created.body.data.url as string).split('/s/')[1];

    // Duplicate check returns 200 with existing=true
    const dup = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .set('Idempotency-Key', 'int_sc_2')
      .send({
        activity_id: 'a_long_verified',
        theme_id: 'dusk',
        options: { route: true, pace: true, coins: true, podium: false },
      });
    expect(dup.status).toBe(200);
    expect(dup.body.data.existing).toBe(true);

    // Emit appeal.resolved (upheld) on a_long_verified -> disables card & public link returns 410 immediately
    const conn = await amqp.connect(rmqContainer.getAmqpUrl());
    const ch = await conn.createConfirmChannel();
    await ch.assertExchange('chalobhaage.events', 'topic', { durable: true });
    await new Promise<void>((resolve, reject) => {
      ch.publish(
        'chalobhaage.events',
        'appeal.resolved',
        Buffer.from(
          JSON.stringify({
            event_id: 'ev_appeal_upheld_int_1',
            type: 'appeal.resolved',
            version: 1,
            occurred_at: '2026-12-12T10:00:00.000Z',
            producer: 'verification-service',
            trace_id: 'tr_appeal_int',
            payload: {
              appeal_id: 'ap_int_1',
              activity_id: 'a_long_verified',
              user_id: 'u_alice',
              outcome: 'upheld',
            },
          }),
        ),
        { persistent: true, contentType: 'application/json' },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const row = await prisma.share.findUnique({ where: { id: created.body.data.id } });
      if (row?.status === 'disabled') {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    await ch.close();
    await conn.close();

    const rowAfter = await prisma.share.findUnique({ where: { id: created.body.data.id } });
    expect(rowAfter?.status).toBe('disabled');
    expect(await listBucketKeys()).toHaveLength(0);

    const publicAfter = await request(app.getHttpServer()).get(`/s/${cardToken}`);
    expect(publicAfter.status).toBe(410);
    expect(publicAfter.text).toContain('This share card is no longer available.');
  });

  it('disables race share cards via RabbitMQ on room.results_updated when runner is disqualified', async () => {
    const aliceJwt = await signJwt('u_alice', 'user');
    const created = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .set('Idempotency-Key', 'int_race_dq_1')
      .send({
        room_id: 'r_finished',
        theme_id: 'dusk',
        options: { route: true, pace: true, coins: true, podium: true },
      });
    expect(created.status).toBe(201);
    const raceToken = (created.body.data.url as string).split('/s/')[1];

    const conn = await amqp.connect(rmqContainer.getAmqpUrl());
    const ch = await conn.createConfirmChannel();
    await ch.assertExchange('chalobhaage.events', 'topic', { durable: true });
    await new Promise<void>((resolve, reject) => {
      ch.publish(
        'chalobhaage.events',
        'room.results_updated',
        Buffer.from(
          JSON.stringify({
            event_id: 'ev_room_upd_int_1',
            type: 'room.results_updated',
            version: 1,
            occurred_at: '2026-12-12T11:00:00.000Z',
            producer: 'room-service',
            trace_id: 'tr_room_int',
            payload: {
              room_id: 'r_finished',
              results_version: 2,
              reason: 'runner_disqualified',
              trigger_activity_id: 'a_alice_race',
              trigger_subject_id: 'u_alice',
              podium_ids: ['m_2'],
              affected_members: [
                {
                  member_id: 'm_1',
                  subject_id: 'u_alice',
                  subject_type: 'user',
                  previous_rank: 1,
                  new_rank: null,
                  disqualified: true,
                  restored: false,
                  verification_state: 'disqualified',
                },
              ],
            },
          }),
        ),
        { persistent: true, contentType: 'application/json' },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const row = await prisma.share.findUnique({ where: { id: created.body.data.id } });
      if (row?.status === 'disabled') {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    await ch.close();
    await conn.close();

    const rowAfter = await prisma.share.findUnique({ where: { id: created.body.data.id } });
    expect(rowAfter?.status).toBe('disabled');
    expect(rowAfter?.disabled_reason).toBe('runner_disqualified');

    const publicAfter = await request(app.getHttpServer()).get(`/s/${raceToken}`);
    expect(publicAfter.status).toBe(410);
  });
});
