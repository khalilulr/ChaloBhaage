import { execSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { generateSteadyRun } from '../src/domain/fixtures/synthetic-tracks';
import { TrackPoint } from '../src/domain/types';
import { decodeTrack } from '../src/modules/tracks/track-codec';
import {
  StorageUnavailableError,
  TRACK_STORAGE,
  TrackStorage,
} from '../src/modules/tracks/track-storage.interface';
import { PrismaService } from '../src/prisma/prisma.service';
import { JwksTestServer } from './helpers/jwks-test-server';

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

describe('Step 5 Read, Delete & Internal API (Supertest + Testcontainers)', () => {
  let pgContainer: StartedTestContainer;
  let minioContainer: StartedTestContainer;
  let s3Client: S3Client;
  let jwksServer: JwksTestServer;
  let app: INestApplication;
  let prisma: PrismaService;
  let trackStorage: TrackStorage;

  const bucket = 'chalobhaage-tracks';
  const internalToken = 'step5-internal-secret-token';

  beforeAll(async () => {
    jwksServer = new JwksTestServer();
    await jwksServer.start();

    pgContainer = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'activity_db',
        POSTGRES_USER: 'activity',
        POSTGRES_PASSWORD: 'activity_pass',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();

    minioContainer = await new GenericContainer(resolveMinioImage())
      .withCommand(['server', '/tmp/data'])
      .withEnvironment({
        MINIO_ROOT_USER: 'minioadmin',
        MINIO_ROOT_PASSWORD: 'minioadmin',
      })
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
      .start();

    const databaseUrl = `postgresql://activity:activity_pass@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/activity_db`;
    const s3Endpoint = `http://${minioContainer.getHost()}:${minioContainer.getMappedPort(9000)}`;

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

    process.env['NODE_ENV'] = 'test';
    process.env['DISABLE_RABBITMQ'] = 'true';
    process.env['DATABASE_URL'] = databaseUrl;
    process.env['RABBITMQ_URL'] = 'amqp://guest:guest@localhost:5672';
    process.env['S3_ENDPOINT'] = s3Endpoint;
    process.env['S3_REGION'] = 'us-east-1';
    process.env['S3_BUCKET'] = bucket;
    process.env['S3_ACCESS_KEY'] = 'minioadmin';
    process.env['S3_SECRET_KEY'] = 'minioadmin';
    process.env['IDENTITY_JWKS_URL'] = jwksServer.jwksUrl;
    process.env['INTERNAL_API_TOKEN'] = internalToken;
    process.env['SIGNED_URL_TTL_S'] = '2';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaService);
    trackStorage = app.get<TrackStorage>(TRACK_STORAGE);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (s3Client) s3Client.destroy();
    if (jwksServer) await jwksServer.stop();
    await Promise.all([
      pgContainer ? pgContainer.stop() : Promise.resolve(),
      minioContainer ? minioContainer.stop() : Promise.resolve(),
    ]);
  });

  async function listBucketKeys(): Promise<string[]> {
    const res = await s3Client.send(new ListObjectsV2Command({ Bucket: bucket }));
    return (res.Contents ?? []).map((o) => o.Key!).filter(Boolean);
  }

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "splits", "activity_outcomes", "activities", "outbox", "processed_events", "object_cleanup" RESTART IDENTITY CASCADE',
    );
    const keys = await listBucketKeys();
    await Promise.all(keys.map((k) => trackStorage.delete(k)));
  });

  function freshTrack(distanceM = 5_200): TrackPoint[] {
    const pts = generateSteadyRun(distanceM, 300, 10);
    const t0 = pts[0].t;
    return pts.map((p) => ({ ...p, t: p.t - t0 }));
  }

  async function uploadSample(
    token: string,
    overrides: Record<string, unknown> = {},
  ): Promise<string> {
    const now = Date.now();
    const clientRunId =
      (overrides.client_run_id as string | undefined) ??
      `run-${now}-${Math.random().toString(36).slice(2, 8)}`;

    const payload: Record<string, unknown> = {
      client_run_id: clientRunId,
      activity_type: 'run',
      started_at: new Date(now - 30 * 60_000).toISOString(),
      ended_at: new Date(now - 60_000).toISOString(),
      duration_s: 1560,
      reported_distance_m: 5200,
      device_model: 'Pixel 8',
      app_version: '1.4.0',
      track: freshTrack(5_200),
      ...overrides,
    };

    const res = await request(app.getHttpServer())
      .post('/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', clientRunId)
      .send(payload)
      .expect(202);

    return res.body.data.activity_id as string;
  }

  describe('GET /v1/activities/:id & signed route_url', () => {
    it('returns owner detail shapes across pending, verified, rejected, needs_review, walk, treadmill and enforces owner isolation + signed URL expiry', async () => {
      const ownerToken = await jwksServer.signToken({ sub: 'u_owner_1', sub_type: 'user' });
      const otherToken = await jwksServer.signToken({ sub: 'u_other_2', sub_type: 'user' });

      const runId = await uploadSample(ownerToken, { client_run_id: 'step5-run-0001' });
      const walkId = await uploadSample(ownerToken, {
        client_run_id: 'step5-walk-0001',
        activity_type: 'walk',
        steps: 3100,
        track: freshTrack(2_100),
      });
      const tmId = await uploadSample(ownerToken, {
        client_run_id: 'step5-tm-0001',
        activity_type: 'treadmill',
        distance_m: 3000,
        source: 'manual',
        track: undefined,
      });

      // Another user gets 404
      const foreign = await request(app.getHttpServer())
        .get(`/v1/activities/${runId}`)
        .set('Authorization', `Bearer ${otherToken}`)
        .expect(404);
      expect(foreign.body.error.code).toBe('NOT_FOUND');

      // Pending shape
      const pendingRes = await request(app.getHttpServer())
        .get(`/v1/activities/${runId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      expect(pendingRes.body.data).toMatchObject({
        id: runId,
        type: 'run',
        status: 'pending',
        coins_awarded: null,
        level_result: null,
      });
      expect(pendingRes.body.data.splits).toHaveLength(5);
      expect(pendingRes.body.data.best_km_s).toEqual(expect.any(Number));
      const signedUrl = pendingRes.body.data.route_url as string;
      expect(signedUrl).toContain('X-Amz-Signature');

      // Signed URL works now, then expires
      const okFetch = await fetch(signedUrl);
      expect(okFetch.status).toBe(200);
      await new Promise((r) => setTimeout(r, 2600));
      const expiredFetch = await fetch(signedUrl);
      expect(expiredFetch.status).toBe(403);

      // Walk & treadmill have no splits and no route_url
      const walkRes = await request(app.getHttpServer())
        .get(`/v1/activities/${walkId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      expect(walkRes.body.data.splits).toEqual([]);
      expect(walkRes.body.data.best_km_s).toBeNull();
      expect(walkRes.body.data.route_url).toBeNull();

      const tmRes = await request(app.getHttpServer())
        .get(`/v1/activities/${tmId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      expect(tmRes.body.data.splits).toEqual([]);
      expect(tmRes.body.data.route_url).toBeNull();

      // Verified shape with outcomes
      await prisma.activity.update({ where: { id: runId }, data: { status: 'verified' } });
      await prisma.activityOutcome.create({
        data: { activity_id: runId, coins_awarded: 42, level_cleared: true, new_level: 3 },
      });
      const verifiedRes = await request(app.getHttpServer())
        .get(`/v1/activities/${runId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      expect(verifiedRes.body.data.status).toBe('verified');
      expect(verifiedRes.body.data.coins_awarded).toBe(42);
      expect(verifiedRes.body.data.level_result).toEqual({ cleared: true, new_level: 3 });

      // needs_review shape with restricted sharing and appeal enabled
      await prisma.activity.update({ where: { id: runId }, data: { status: 'needs_review' } });
      const reviewRes = await request(app.getHttpServer())
        .get(`/v1/activities/${runId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      expect(reviewRes.body.data).toMatchObject({
        id: runId,
        type: 'run',
        status: 'needs_review',
        started_at: expect.any(String),
        distance_m: expect.any(Number),
        duration_s: 1560,
        appeal_available: true,
        can_appeal: true,
        can_share: false,
        share_disabled_reason: 'pending_review',
        coins_held: true,
        coins: { amount: 42, status: 'held' },
      });
      expect(reviewRes.body.data.splits).toHaveLength(5);
      expect(reviewRes.body.data.route_preview?.points?.length).toBeGreaterThan(0);

      // rejected shape
      await prisma.activity.update({ where: { id: runId }, data: { status: 'rejected' } });
      const rejectedRes = await request(app.getHttpServer())
        .get(`/v1/activities/${runId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      expect(rejectedRes.body.data.status).toBe('rejected');
      expect(rejectedRes.body.data.splits).toHaveLength(5);
    });
  });

  describe('GET /v1/activities & GET /v1/activities/summary', () => {
    it('blocks guests with 403 ACCOUNT_REQUIRED, routes summary before :id, paginates same-timestamp rows, rejects tampered cursors, and filters accurately', async () => {
      const userToken = await jwksServer.signToken({ sub: 'u_list_01', sub_type: 'user' });
      const guestToken = await jwksServer.signToken({ sub: 'g_list_01', sub_type: 'guest' });

      const guestList = await request(app.getHttpServer())
        .get('/v1/activities')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(403);
      expect(guestList.body.error.code).toBe('ACCOUNT_REQUIRED');

      const guestSummary = await request(app.getHttpServer())
        .get('/v1/activities/summary')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(403);
      expect(guestSummary.body.error.code).toBe('ACCOUNT_REQUIRED');

      // Seed 5 runs sharing the EXACT same started_at timestamp to prove deterministic (started_at, id) keyset pagination
      const sharedStart = new Date('2026-12-02T05:00:00.000Z');
      const sharedEnd = new Date('2026-12-02T05:30:00.000Z');
      const ids = ['a_01PAGE_05', 'a_01PAGE_04', 'a_01PAGE_03', 'a_01PAGE_02', 'a_01PAGE_01'];

      for (let idx = 0; idx < ids.length; idx++) {
        await prisma.activity.create({
          data: {
            id: ids[idx],
            owner_id: 'u_list_01',
            owner_type: 'user',
            client_run_id: `page-run-0${idx}`,
            payload_hash: `hash-p-${idx}`,
            activity_type: idx === 4 ? 'walk' : 'run',
            status: idx <= 2 ? 'verified' : idx === 3 ? 'needs_review' : 'pending',
            started_at: sharedStart,
            ended_at: sharedEnd,
            duration_s: 1500,
            distance_m: 5000,
            avg_pace_s_per_km: 300,
            route_polyline: '_p~iF~ps|U',
            deleted_at: idx === 2 ? new Date() : null, // deleted item excluded everywhere
          },
        });
      }

      // Add splits to verified runs (a_01PAGE_05 & a_01PAGE_04; a_01PAGE_03 is deleted)
      for (const runId of ['a_01PAGE_05', 'a_01PAGE_04']) {
        const splitS = runId === 'a_01PAGE_05' ? 270 : 300;
        await prisma.split.createMany({
          data: [1, 2, 3, 4, 5].map((km_index) => ({
            activity_id: runId,
            km_index,
            split_s: splitS,
          })),
        });
      }

      // Page 1 (limit=2) -> [05, 04]
      const p1 = await request(app.getHttpServer())
        .get('/v1/activities?limit=2')
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);
      expect(p1.body.data.items.map((x: { id: string }) => x.id)).toEqual([
        'a_01PAGE_05',
        'a_01PAGE_04',
      ]);
      expect(p1.body.data.has_more).toBe(true);
      expect(p1.body.data.next_cursor).toBeTruthy();

      // Page 2 -> [02, 01] (03 skipped because soft-deleted)
      const p2 = await request(app.getHttpServer())
        .get(`/v1/activities?limit=2&cursor=${encodeURIComponent(p1.body.data.next_cursor)}`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);
      expect(p2.body.data.items.map((x: { id: string }) => x.id)).toEqual([
        'a_01PAGE_02',
        'a_01PAGE_01',
      ]);
      expect(p2.body.data.has_more).toBe(false);
      expect(p2.body.data.next_cursor).toBeNull();

      // Tampered cursor -> 422
      const tamperedCursor = `${(p1.body.data.next_cursor as string).slice(0, -3)}XXX`;
      const badCursor = await request(app.getHttpServer())
        .get(`/v1/activities?cursor=${encodeURIComponent(tamperedCursor)}`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(422);
      expect(badCursor.body.error.code).toBe('VALIDATION_FAILED');

      // Filters
      const filteredWalk = await request(app.getHttpServer())
        .get('/v1/activities?type=walk&status=pending')
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);
      expect(filteredWalk.body.data.items.map((x: { id: string }) => x.id)).toEqual([
        'a_01PAGE_01',
      ]);

      // Summary: route order works (never hits :id) and counts only verified non-deleted (05 & 04 = 10 km, 2 runs, best 5k = 5 * 270 = 1350)
      const sumRes = await request(app.getHttpServer())
        .get('/v1/activities/summary')
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);
      expect(sumRes.body.data).toEqual({
        total_km: 10,
        runs: 2,
        walks: 0,
        best_5k_s: 1350,
        current_streak_days: null,
      });
    });
  });

  describe('DELETE /v1/activities/:id', () => {
    it('soft-deletes activity, removes S3 object, is repeatable (204), and records object_cleanup when storage fails', async () => {
      const userToken = await jwksServer.signToken({ sub: 'u_del_01', sub_type: 'user' });
      const otherToken = await jwksServer.signToken({ sub: 'u_del_02', sub_type: 'user' });
      const guestToken = await jwksServer.signToken({ sub: 'g_del_01', sub_type: 'guest' });

      const actId = await uploadSample(userToken, { client_run_id: 'del-happy-0001' });

      await request(app.getHttpServer())
        .delete(`/v1/activities/${actId}`)
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .delete(`/v1/activities/${actId}`)
        .set('Authorization', `Bearer ${otherToken}`)
        .expect(404);

      expect(await listBucketKeys()).toHaveLength(1);

      // Happy delete -> 204
      await request(app.getHttpServer())
        .delete(`/v1/activities/${actId}`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(204);

      expect(await listBucketKeys()).toHaveLength(0);
      const afterDel = await prisma.activity.findUnique({ where: { id: actId } });
      expect(afterDel!.deleted_at).not.toBeNull();
      expect(afterDel!.track_ref).toBeNull();
      expect(afterDel!.route_polyline).toBeNull();

      // Repeatable -> 204
      await request(app.getHttpServer())
        .delete(`/v1/activities/${actId}`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(204);

      // Deleted activity returns 404 on GET
      await request(app.getHttpServer())
        .get(`/v1/activities/${actId}`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(404);

      // Storage failure during delete -> still 204 and records key in object_cleanup
      const act2Id = await uploadSample(userToken, { client_run_id: 'del-s3-fail-0001' });
      const act2Before = await prisma.activity.findUnique({ where: { id: act2Id } });
      const spy = jest
        .spyOn(trackStorage, 'delete')
        .mockRejectedValueOnce(new StorageUnavailableError('MinIO offline'));
      try {
        await request(app.getHttpServer())
          .delete(`/v1/activities/${act2Id}`)
          .set('Authorization', `Bearer ${userToken}`)
          .expect(204);
      } finally {
        spy.mockRestore();
      }

      const cleanupRows = await prisma.objectCleanup.findMany();
      expect(cleanupRows).toHaveLength(1);
      expect(cleanupRows[0].key).toBe(act2Before!.track_ref);
      expect(cleanupRows[0].last_error).toContain('MinIO offline');
    });
  });

  describe('Internal endpoints (/internal/activities/:id and /track)', () => {
    it('enforces X-Internal-Token, returns full internal metadata, and streams raw gzipped track', async () => {
      const userToken = await jwksServer.signToken({ sub: 'u_int_01', sub_type: 'user' });
      const pts = freshTrack(2_200).map((p, i) => (i === 1 ? { ...p, acc: 120 } : p));
      const runId = await uploadSample(userToken, {
        client_run_id: 'internal-run-0001',
        reported_distance_m: 2500,
        track: pts,
      });
      const walkId = await uploadSample(userToken, {
        client_run_id: 'internal-walk-0001',
        activity_type: 'walk',
        steps: 3450,
        mock_location: true,
        track: freshTrack(1_500),
      });
      const tmId = await uploadSample(userToken, {
        client_run_id: 'internal-tm-0001',
        activity_type: 'treadmill',
        distance_m: 1500,
        source: 'manual',
        track: undefined,
      });

      // Missing token -> 401 (both metadata and track)
      await request(app.getHttpServer()).get(`/internal/activities/${runId}`).expect(401);
      await request(app.getHttpServer()).get(`/internal/activities/${runId}/track`).expect(401);
      // Wrong token -> 401
      await request(app.getHttpServer())
        .get(`/internal/activities/${runId}`)
        .set('X-Internal-Token', 'wrong-token')
        .expect(401);
      await request(app.getHttpServer())
        .get(`/internal/activities/${runId}/track`)
        .set('X-Internal-Token', 'wrong-token')
        .expect(401);
      // User JWT alone -> 401
      await request(app.getHttpServer())
        .get(`/internal/activities/${runId}`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(401);
      await request(app.getHttpServer())
        .get(`/internal/activities/${runId}/track`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(401);

      const metaRes = await request(app.getHttpServer())
        .get(`/internal/activities/${runId}`)
        .set('X-Internal-Token', internalToken)
        .expect(200);
      expect(metaRes.body.data).toMatchObject({
        id: runId,
        owner_id: 'u_int_01',
        owner_type: 'user',
        type: 'run',
        source: 'gps',
        status: 'pending',
        point_count: pts.length,
        dropped_points: 1,
        steps: null,
        reported_distance_m: 2500,
        track_available: true,
        payload_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        device: { model: 'Pixel 8', app_version: '1.4.0', mock_location: false },
      });
      expect(metaRes.body.data.computed_distance_m).toEqual(expect.any(Number));
      expect(metaRes.body.data.avg_pace_s_per_km).toEqual(expect.any(Number));
      expect(metaRes.body.data.splits).toHaveLength(2);
      expect((metaRes.body.data.splits as unknown[]).every((s) => Number.isInteger(s))).toBe(true);

      const walkMetaRes = await request(app.getHttpServer())
        .get(`/internal/activities/${walkId}`)
        .set('X-Internal-Token', internalToken)
        .expect(200);
      expect(walkMetaRes.body.data.steps).toBe(3450);
      expect(walkMetaRes.body.data.device.mock_location).toBe(true);

      // Treadmill has no track -> 404
      await request(app.getHttpServer())
        .get(`/internal/activities/${tmId}/track`)
        .set('X-Internal-Token', internalToken)
        .expect(404);

      // Soft-deleted activity returns 404 on internal metadata and track
      await request(app.getHttpServer())
        .delete(`/v1/activities/${walkId}`)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(204);
      await request(app.getHttpServer())
        .get(`/internal/activities/${walkId}`)
        .set('X-Internal-Token', internalToken)
        .expect(404);
      await request(app.getHttpServer())
        .get(`/internal/activities/${walkId}/track`)
        .set('X-Internal-Token', internalToken)
        .expect(404);

      // Stream raw gzipped wire response and verify Content-Encoding: gzip + decoded track matches
      await app.listen(0, '127.0.0.1');
      const addr = app.getHttpServer().address() as { port: number };
      const wire = await new Promise<{
        status: number;
        headers: http.IncomingHttpHeaders;
        buf: Buffer;
      }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: `/internal/activities/${runId}/track`,
            method: 'GET',
            headers: { 'X-Internal-Token': internalToken },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                buf: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });

      expect(wire.status).toBe(200);
      expect(wire.headers['content-encoding']).toBe('gzip');
      const decoded = await decodeTrack(wire.buf, 20_971_520);
      expect(decoded).toHaveLength(pts.length);
      expect(decoded[0].lat).toBeCloseTo(pts[0].lat, 6);
    });

    it('validates and persists POST /internal/activities/room-partial through real ValidationPipe', async () => {
      const startedAt = '2026-12-03T09:00:00.000Z';
      const endedAt = '2026-12-03T09:07:00.000Z';
      const payload = {
        owner_id: 'u_partial_pipe_1',
        owner_type: 'user',
        client_run_id: 'room-leave-rm_pipe_1-m_1',
        room_id: 'rm_pipe_1',
        activity_type: 'run',
        started_at: startedAt,
        ended_at: endedAt,
        duration_s: 420,
        distance_m: 1450,
        track: [
          { lat: 28.6139, lng: 77.209, t: 0 },
          { lat: 28.618, lng: 77.211, t: 210 },
        ],
      };

      const first = await request(app.getHttpServer())
        .post('/internal/activities/room-partial')
        .set('X-Internal-Token', internalToken)
        .send(payload)
        .expect(200);
      expect(first.body.data).toMatchObject({
        status: 'left',
        distance_m: 1450,
        duration_s: 420,
        replayed: false,
      });
      expect(first.body.data.activity_id).toMatch(/^a_[0-9A-Za-z]+$/);

      const dbRow = await prisma.activity.findUnique({
        where: { id: first.body.data.activity_id as string },
      });
      expect(dbRow).toMatchObject({
        owner_id: 'u_partial_pipe_1',
        status: 'left',
        source: 'room_leave',
        room_id: 'rm_pipe_1',
      });

      const replay = await request(app.getHttpServer())
        .post('/internal/activities/room-partial')
        .set('X-Internal-Token', internalToken)
        .send(payload)
        .expect(200);
      expect(replay.body.data).toMatchObject({
        activity_id: first.body.data.activity_id,
        replayed: true,
      });

      await request(app.getHttpServer())
        .post('/internal/activities/room-partial')
        .set('X-Internal-Token', internalToken)
        .send({ ...payload, client_run_id: 'room-leave-bad-1', distance_m: -5 })
        .expect(400);

      await request(app.getHttpServer())
        .post('/internal/activities/room-partial')
        .set('X-Internal-Token', internalToken)
        .send({
          ...payload,
          client_run_id: 'room-leave-bad-2',
          track: [{ lat: 999, lng: 77.209, t: 0 }],
        })
        .expect(400);
    });
  });
});
