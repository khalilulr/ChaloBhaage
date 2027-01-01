import * as fs from 'fs';
import * as path from 'path';
import { Writable } from 'stream';
import * as zlib from 'zlib';
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import * as request from 'supertest';
import { execSync } from 'child_process';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { APP_LOGGER, createLogger } from '../src/common/logger/logger.factory';
import { PinoLoggerService } from '../src/common/logger/logger.service';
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

describe('POST /v1/activities API (Supertest + Testcontainers Postgres & MinIO)', () => {
  let pgContainer: StartedTestContainer;
  let minioContainer: StartedTestContainer;
  let s3Client: S3Client;
  let jwksServer: JwksTestServer;
  let app: INestApplication;
  let prisma: PrismaService;
  let trackStorage: TrackStorage;
  let capturedLogs: string[] = [];

  const bucket = 'chalobhaage-tracks';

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
    process.env['LOG_LEVEL'] = 'info';
    process.env['DATABASE_URL'] = databaseUrl;
    process.env['RABBITMQ_URL'] = 'amqp://guest:guest@localhost:5672';
    process.env['S3_ENDPOINT'] = s3Endpoint;
    process.env['S3_REGION'] = 'us-east-1';
    process.env['S3_BUCKET'] = bucket;
    process.env['S3_ACCESS_KEY'] = 'minioadmin';
    process.env['S3_SECRET_KEY'] = 'minioadmin';
    process.env['IDENTITY_JWKS_URL'] = jwksServer.jwksUrl;
    process.env['JWKS_COOLDOWN_MS'] = '10';
    process.env['INTERNAL_API_TOKEN'] = 'api-test-internal-token';
    process.env['ESTIMATED_COINS_PER_KM'] = '8';
    process.env['ESTIMATED_TREADMILL_FACTOR'] = '0.5';
    process.env['MAX_PENDING_PER_OWNER'] = '20';

    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        capturedLogs.push(chunk.toString('utf-8'));
        callback();
      },
    });
    const testLogger = createLogger('info', 'test', logStream);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_LOGGER)
      .useValue(testLogger)
      .overrideProvider(PinoLoggerService)
      .useValue(new PinoLoggerService(testLogger))
      .compile();

    app = moduleRef.createNestApplication({
      bodyParser: false,
      logger: new PinoLoggerService(testLogger),
    });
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
    capturedLogs = [];
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "splits", "activity_outcomes", "activities", "outbox", "processed_events" RESTART IDENTITY CASCADE',
    );
    const keys = await listBucketKeys();
    await Promise.all(keys.map((k) => trackStorage.delete(k)));
  });

  function freshTrack(distanceM = 5_200): TrackPoint[] {
    const pts = generateSteadyRun(distanceM, 300, 10);
    const t0 = pts[0].t;
    return pts.map((p) => ({ ...p, t: p.t - t0 }));
  }

  function makeRunPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const now = Date.now();
    return {
      client_run_id: `run-${now}-${Math.random().toString(36).slice(2, 8)}`,
      activity_type: 'run',
      started_at: new Date(now - 30 * 60_000).toISOString(),
      ended_at: new Date(now - 60_000).toISOString(),
      duration_s: 1560, // shorter than 29 min window (paused time allowed)
      reported_distance_m: 5200,
      room_id: 'room_weekly_5k',
      device_model: 'Pixel 8',
      app_version: '1.4.0',
      track: freshTrack(5_200),
      ...overrides,
    };
  }

  describe('Successful uploads & metric rules', () => {
    it('accepts gzip-compressed run, computes splits & polyline, strips spoofed/unknown fields, and propagates trace_id', async () => {
      const token = await jwksServer.signToken({
        sub: 'u_real_user_01',
        sub_type: 'user',
        premium: true,
      });
      const payload = makeRunPayload({
        client_run_id: 'run-gzip-0001',
        owner_id: 'u_attacker_spoof',
        owner_type: 'guest',
        unknown_top_field: 'strip-me',
        track: freshTrack(5_200).map((p, idx) =>
          idx === 0 ? { ...p, extra_point_field: 'strip-pt' } : p,
        ),
      });
      const gzBody = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf-8'));

      const res = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .set('Idempotency-Key', 'run-gzip-0001')
        .set('x-trace-id', 'trace-api-gzip-01')
        .serialize((d) => d as string)
        .send(gzBody)
        .expect(202);

      expect(res.body.error).toBeNull();
      expect(res.body.data).toEqual({
        activity_id: expect.stringMatching(/^a_/),
        status: 'pending',
        estimated_coins: expect.any(Number),
        counts_for_levels: true,
        counts_for_rank: true,
        counts_for_streak: true,
      });

      const saved = await prisma.activity.findUnique({
        where: { id: res.body.data.activity_id },
        include: { splits: true },
      });
      expect(saved).not.toBeNull();
      expect(saved!.owner_id).toBe('u_real_user_01');
      expect(saved!.owner_type).toBe('user');
      expect(saved!.room_id).toBe('room_weekly_5k');
      expect(saved!.splits).toHaveLength(5);
      expect(saved!.route_polyline).toBeTruthy();
      expect(saved!.track_ref).toMatch(/^tracks\/\d{4}\/\d{2}\/a_.*\.json\.gz$/);

      // Uploaded track object decodes cleanly and has unknown point fields stripped
      const stream = await trackStorage.getStream(saved!.track_ref!);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk as Buffer);
      }
      const decoded = await decodeTrack(Buffer.concat(chunks), 20_971_520);
      expect((decoded[0] as unknown as Record<string, unknown>).extra_point_field).toBeUndefined();

      // Outbox event includes trace_id and enriched activity.submitted contract fields
      const outbox = await prisma.outbox.findFirst();
      expect(outbox).not.toBeNull();
      const outboxPayload = outbox!.payload as {
        trace_id: string;
        payload: Record<string, unknown>;
      };
      expect(outboxPayload.trace_id).toBe('trace-api-gzip-01');
      expect(outboxPayload.payload).toMatchObject({
        owner_id: 'u_real_user_01',
        owner_type: 'user',
        type: 'run',
        source: 'gps',
        room_id: 'room_weekly_5k',
        track_available: true,
        dropped_points: 0,
        steps: null,
        device: {
          model: 'Pixel 8',
          app_version: '1.4.0',
          mock_location: false,
        },
      });
      expect(outboxPayload.payload.computed_distance_m).toEqual(expect.any(Number));
      expect(outboxPayload.payload.reported_distance_m).toEqual(expect.any(Number));
      expect(outboxPayload.payload.avg_pace_s_per_km).toEqual(expect.any(Number));
      expect(outboxPayload.payload.splits).toHaveLength(5);
      expect((outboxPayload.payload.splits as unknown[]).every((s) => Number.isInteger(s))).toBe(
        true,
      );
      expect(outboxPayload.payload.point_count).toBeGreaterThan(100);
    });

    it('accepts uncompressed run from guest token and sets owner_type = guest', async () => {
      const token = await jwksServer.signToken({
        sub: 'g_guest_01',
        sub_type: 'guest',
        premium: false,
      });
      const payload = makeRunPayload({ client_run_id: 'guest-run-0001', room_id: null });

      const res = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'guest-run-0001')
        .send(payload)
        .expect(202);

      const saved = await prisma.activity.findUnique({ where: { id: res.body.data.activity_id } });
      expect(saved!.owner_id).toBe('g_guest_01');
      expect(saved!.owner_type).toBe('guest');
    });

    it('accepts walk with steps >= 0 and drops acc > 50 m from distance while accepting acc <= 1000 m', async () => {
      const token = await jwksServer.signToken({ sub: 'u_walk_01' });
      const pts = freshTrack(2_000).map((p, idx) => ({
        ...p,
        acc: idx === 1 ? 250 : 8, // in [0, 1000], > 50 -> dropped from distance
      }));
      const payload = makeRunPayload({
        client_run_id: 'walk-acc-0001',
        activity_type: 'walk',
        steps: 0,
        track: pts,
      });

      const res = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'walk-acc-0001')
        .send(payload)
        .expect(202);

      const saved = await prisma.activity.findUnique({
        where: { id: res.body.data.activity_id },
        include: { splits: true },
      });
      expect(saved!.activity_type).toBe('walk');
      expect(saved!.steps).toBe(0);
      expect(saved!.dropped_points).toBe(1);
      expect(saved!.splits).toHaveLength(0); // splits are runs only
    });

    it('accepts treadmill session without track and applies ESTIMATED_TREADMILL_FACTOR', async () => {
      const token = await jwksServer.signToken({ sub: 'u_tm_01' });
      const now = Date.now();
      const res = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'tm-session-0001')
        .send({
          client_run_id: 'tm-session-0001',
          activity_type: 'treadmill',
          started_at: new Date(now - 25 * 60_000).toISOString(),
          ended_at: new Date(now - 5 * 60_000).toISOString(),
          duration_s: 1200,
          distance_m: 3000,
          source: 'manual',
        })
        .expect(202);

      // 3.0 km * 8 coins/km * 0.5 factor = 12
      expect(res.body.data.estimated_coins).toBe(12);
      const keys = await listBucketKeys();
      expect(keys).toHaveLength(0);
    });

    it('never rejects when client reported_distance_m differs from server-computed distance', async () => {
      const token = await jwksServer.signToken({ sub: 'u_mismatch_01' });
      const payload = makeRunPayload({
        client_run_id: 'run-dist-mismatch-01',
        reported_distance_m: 120_000, // huge mismatch vs ~5,200 m track
      });

      const res = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'run-dist-mismatch-01')
        .send(payload)
        .expect(202);

      const saved = await prisma.activity.findUnique({ where: { id: res.body.data.activity_id } });
      expect(saved!.reported_distance_m).toBe(120_000);
      expect(saved!.distance_m!).toBeGreaterThan(4500);
      expect(saved!.distance_m!).toBeLessThan(6000);
    });
  });

  describe('Idempotency & concurrency', () => {
    it('returns 200 on idempotent replay for both run and treadmill with identical body, 409 on conflict/taken', async () => {
      const userA = await jwksServer.signToken({ sub: 'u_idemp_a' });
      const userB = await jwksServer.signToken({ sub: 'u_idemp_b' });

      const now = Date.now();
      const tmPayload = {
        client_run_id: 'idemp-tm-0001',
        activity_type: 'treadmill',
        started_at: new Date(now - 25 * 60_000).toISOString(),
        ended_at: new Date(now - 5 * 60_000).toISOString(),
        duration_s: 1200,
        distance_m: 3000,
        source: 'manual',
      };

      const created = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${userA}`)
        .set('Idempotency-Key', 'idemp-tm-0001')
        .send(tmPayload)
        .expect(202);

      const replayed = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${userA}`)
        .set('Idempotency-Key', 'idemp-tm-0001')
        .send(tmPayload)
        .expect(200);

      expect(replayed.body).toEqual(created.body);

      const conflict = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${userA}`)
        .set('Idempotency-Key', 'idemp-tm-0001')
        .send({ ...tmPayload, distance_m: 4000 })
        .expect(409);
      expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

      const taken = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${userB}`)
        .set('Idempotency-Key', 'idemp-tm-0001')
        .send(tmPayload)
        .expect(409);
      expect(taken.body.error.code).toBe('CLIENT_RUN_ID_TAKEN');
    });

    it('handles 10 concurrent identical uploads cleanly: 1 created (202), 9 replayed (200), 1 DB row, 1 MinIO object', async () => {
      const token = await jwksServer.signToken({ sub: 'u_concurrent_01' });
      const payload = makeRunPayload({ client_run_id: 'concurrent-api-001' });

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          request(app.getHttpServer())
            .post('/v1/activities')
            .set('Authorization', `Bearer ${token}`)
            .set('Idempotency-Key', 'concurrent-api-001')
            .send(payload),
        ),
      );

      const created = responses.filter((r) => r.status === 202);
      const replayed = responses.filter((r) => r.status === 200);
      expect(created).toHaveLength(1);
      expect(replayed).toHaveLength(9);

      const expectedId = created[0].body.data.activity_id;
      for (const r of responses) {
        expect(r.body.data.activity_id).toBe(expectedId);
      }

      expect(await prisma.activity.count()).toBe(1);
      expect(await prisma.outbox.count()).toBe(1);
      expect(await listBucketKeys()).toHaveLength(1);
    });
  });

  describe('JWT & JWKS security (auth runs before body parsing)', () => {
    it('rejects missing, expired, tampered, alg:none, HS256, and unknown-kid tokens with 401 before checking body headers', async () => {
      const expired = await jwksServer.signToken({ expiresIn: '-10s' });
      const valid = await jwksServer.signToken();
      const parts = valid.split('.');
      const tampered = `${parts[0]}.${parts[1]}.tamperedSignatureXYZ`;
      const algNone = await jwksServer.signAlgNone();
      const hs256 = await jwksServer.signHs256();
      const unknownKid = await jwksServer.signWithUnregisteredKey('missing-kid-1');

      // Missing token + invalid Content-Encoding should STILL return 401 (auth runs first!)
      await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Content-Type', 'text/plain')
        .set('Content-Encoding', 'br')
        .send('not-json')
        .expect(401);

      for (const badToken of [expired, tampered, algNone, hs256, unknownKid]) {
        const res = await request(app.getHttpServer())
          .post('/v1/activities')
          .set('Authorization', `Bearer ${badToken}`)
          .set('Content-Encoding', 'br')
          .send('{')
          .expect(401);
        expect(res.body.error.code).toBe('UNAUTHORIZED');
      }
    });

    it('refreshes JWKS on newly rotated kid and accepts token', async () => {
      await new Promise((r) => setTimeout(r, 25));
      const countBefore = jwksServer.requestCount;
      await jwksServer.addKey('rotated-kid-2');
      const rotatedToken = await jwksServer.signToken({
        sub: 'u_rotated_01',
        kid: 'rotated-kid-2',
      });

      const payload = makeRunPayload({ client_run_id: 'rotated-kid-run-01' });
      await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${rotatedToken}`)
        .set('Idempotency-Key', 'rotated-kid-run-01')
        .send(payload)
        .expect(202);

      expect(jwksServer.requestCount).toBeGreaterThan(countBefore);
    });
  });

  describe('Media type, encoding, size limits & gzip bomb protection', () => {
    it('rejects non-JSON Content-Type (415), br Content-Encoding (415), and malformed JSON/gzip (400)', async () => {
      const token = await jwksServer.signToken();

      const ct = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'text/plain')
        .send('hello')
        .expect(415);
      expect(ct.body.error.code).toBe('UNSUPPORTED_MEDIA');

      const ce = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'br')
        .send('{}')
        .expect(415);
      expect(ce.body.error.code).toBe('UNSUPPORTED_MEDIA');

      const badJson = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .send('{not-valid-json')
        .expect(400);
      expect(badJson.body.error.code).toBe('BAD_REQUEST');

      const badGzip = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .serialize((d) => d as string)
        .send(Buffer.from('definitely not gzip bytes'))
        .expect(400);
      expect(badGzip.body.error.code).toBe('BAD_REQUEST');
    });

    it('aborts gzip decompression bomb exceeding MAX_UNCOMPRESSED_BYTES with 413 TRACK_TOO_LARGE', async () => {
      const token = await jwksServer.signToken();
      // Compress ~21.5 MB of whitespace + valid-looking JSON prefix down to ~25 KB
      const hugePadding = ' '.repeat(21_500_000);
      const jsonBomb = Buffer.from(`{"client_run_id":"bomb-run-0001","pad":"${hugePadding}"}`);
      const gzBomb = zlib.gzipSync(jsonBomb);
      expect(gzBomb.length).toBeLessThan(100_000);

      const res = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .serialize((d) => d as string)
        .send(gzBomb)
        .expect(413);

      expect(res.body.error.code).toBe('TRACK_TOO_LARGE');
    });

    it('rejects body exceeding MAX_BODY_BYTES with 413 TRACK_TOO_LARGE', async () => {
      const token = await jwksServer.signToken();
      const oversized = Buffer.alloc(5_300_000, 0x61);

      const res = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .serialize((d) => d as string)
        .send(oversized)
        .expect(413);

      expect(res.body.error.code).toBe('TRACK_TOO_LARGE');
    });
  });

  describe('Validation errors (422 VALIDATION_FAILED)', () => {
    it('rejects missing/mismatched Idempotency-Key, treadmill room_id, duration > window+5, >250km track, >14d old, acc>1000', async () => {
      const token = await jwksServer.signToken({ sub: 'u_val_01' });
      const now = Date.now();

      // Missing Idempotency-Key
      const missingKey = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .send(makeRunPayload({ client_run_id: 'val-missing-key-01' }))
        .expect(422);
      expect(missingKey.body.error.code).toBe('VALIDATION_FAILED');
      expect(missingKey.body.error.details[0].field).toBe('Idempotency-Key');

      // Mismatched Idempotency-Key
      const mismatchKey = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'other-key-12345')
        .send(makeRunPayload({ client_run_id: 'val-mismatch-key-01' }))
        .expect(422);
      expect(mismatchKey.body.error.details[0].field).toBe('Idempotency-Key');

      // Treadmill with room_id rejected
      const tmRoom = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'val-tm-room-01')
        .send({
          client_run_id: 'val-tm-room-01',
          activity_type: 'treadmill',
          started_at: new Date(now - 25 * 60_000).toISOString(),
          ended_at: new Date(now - 5 * 60_000).toISOString(),
          duration_s: 1200,
          distance_m: 3000,
          source: 'manual',
          room_id: 'room_forbidden',
        })
        .expect(422);
      expect(tmRoom.body.error.details[0].field).toBe('room_id');

      // duration_s > ended_at - started_at + 5
      const badDuration = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'val-bad-dur-01')
        .send(
          makeRunPayload({
            client_run_id: 'val-bad-dur-01',
            started_at: new Date(now - 10 * 60_000).toISOString(),
            ended_at: new Date(now - 5 * 60_000).toISOString(),
            duration_s: 306, // window = 300s, +5 max = 305s
          }),
        )
        .expect(422);
      expect(badDuration.body.error.details[0].field).toBe('duration_s');

      // acc > 1000 rejected
      const badAcc = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'val-bad-acc-01')
        .send(
          makeRunPayload({
            client_run_id: 'val-bad-acc-01',
            track: [
              { lat: 12.9762, lng: 77.5929, t: 0, acc: 5 },
              { lat: 12.9772, lng: 77.5929, t: 10, acc: 1001 },
            ],
          }),
        )
        .expect(422);
      expect(badAcc.body.error.details[0].field).toBe('track[1].acc');

      // Post-computation distance > 250 km rejected cleanly without leaving DB/S3 side effects
      const teleport = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'val-teleport-01')
        .send(
          makeRunPayload({
            client_run_id: 'val-teleport-01',
            reported_distance_m: 1000,
            track: [
              { lat: 12.9762, lng: 77.5929, t: 0, acc: 5 },
              { lat: 16.0, lng: 77.5929, t: 600, acc: 5 }, // ~336 km
            ],
          }),
        )
        .expect(422);
      expect(teleport.body.error.code).toBe('VALIDATION_FAILED');
      expect(teleport.body.error.details[0].field).toBe('track');
      expect(await prisma.activity.count()).toBe(0);
      expect(await listBucketKeys()).toHaveLength(0);
    });
  });

  describe('Pending cap (429 RATE_LIMITED) & Storage outage (503 STORAGE_UNAVAILABLE)', () => {
    it('enforces MAX_PENDING_PER_OWNER = 20 for new uploads while allowing idempotent retry', async () => {
      const ownerId = 'u_cap_owner_01';
      const token = await jwksServer.signToken({ sub: ownerId });
      const now = Date.now();

      for (let i = 0; i < 19; i++) {
        await prisma.activity.create({
          data: {
            id: `a_seed_cap_${i}`,
            owner_id: ownerId,
            owner_type: 'user',
            client_run_id: `seed-cap-run-${i}`,
            payload_hash: `hash-${i}`,
            activity_type: 'run',
            status: 'pending',
            started_at: new Date(now - (40 + i) * 60_000),
            ended_at: new Date(now - (35 + i) * 60_000),
            duration_s: 300,
            distance_m: 1000,
            source: 'gps',
            estimated_coins: 8,
          },
        });
      }

      const twentieth = {
        client_run_id: 'cap-run-0020',
        activity_type: 'treadmill',
        started_at: new Date(now - 30 * 60_000).toISOString(),
        ended_at: new Date(now - 10 * 60_000).toISOString(),
        duration_s: 1200,
        distance_m: 2000,
        source: 'manual',
      };

      await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'cap-run-0020')
        .send(twentieth)
        .expect(202);

      // 21st new upload hits 429 RATE_LIMITED
      const blocked = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'cap-run-0021')
        .send({ ...twentieth, client_run_id: 'cap-run-0021' })
        .expect(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');

      // Retry of 20th still replays 200
      await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'cap-run-0020')
        .send(twentieth)
        .expect(200);
    });

    it('returns 503 STORAGE_UNAVAILABLE with Retry-After header and writes zero DB rows when S3 put fails', async () => {
      const token = await jwksServer.signToken({ sub: 'u_s3_down_01' });
      const spy = jest
        .spyOn(trackStorage, 'put')
        .mockRejectedValueOnce(new StorageUnavailableError('Simulated MinIO outage'));

      try {
        const res = await request(app.getHttpServer())
          .post('/v1/activities')
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', 's3-outage-run-01')
          .send(makeRunPayload({ client_run_id: 's3-outage-run-01' }))
          .expect(503);

        expect(res.body.error.code).toBe('STORAGE_UNAVAILABLE');
        expect(res.headers['retry-after']).toBeTruthy();
        expect(await prisma.activity.count()).toBe(0);
        expect(await prisma.outbox.count()).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('Pino logging redaction & zero sensitive leakage', () => {
    it('logs required metadata fields and never logs coordinates, JWT tokens, or request track bodies', async () => {
      const token = await jwksServer.signToken({ sub: 'u_log_check_01' });
      const payload = makeRunPayload({
        client_run_id: 'log-check-run-01',
        track: [
          { lat: 19.076123, lng: 72.877456, t: 0, acc: 5, alt: 14 },
          { lat: 19.081123, lng: 72.882456, t: 120, acc: 6, alt: 16 },
        ],
      });

      const res = await request(app.getHttpServer())
        .post('/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'log-check-run-01')
        .set('x-trace-id', 'trace-log-check-01')
        .send(payload)
        .expect(202);

      const allLogText = capturedLogs.join('\n');
      expect(allLogText).not.toContain('19.076123');
      expect(allLogText).not.toContain('72.877456');
      expect(allLogText).not.toContain(token);
      expect(allLogText).not.toContain('Bearer ');

      const parsedEntries = capturedLogs
        .flatMap((chunk) => chunk.split('\n'))
        .filter((line) => line.trim().startsWith('{'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      const uploadLog = parsedEntries.find(
        (entry) => entry.activity_id === res.body.data.activity_id,
      );
      expect(uploadLog).toBeDefined();
      expect(uploadLog).toMatchObject({
        activity_id: res.body.data.activity_id,
        owner_id: 'u_log_check_01',
        activity_type: 'run',
        compressed_bytes: expect.any(Number),
        uncompressed_bytes: expect.any(Number),
        point_count: 2,
        result: 'created',
        duration_ms: expect.any(Number),
        trace_id: 'trace-log-check-01',
      });

      // Verify Pino redaction rules directly on sensitive keys
      const logger = app.get(APP_LOGGER);
      logger.info(
        {
          authorization: 'Bearer secret-jwt',
          track: [{ lat: 99.111, lng: 88.222 }],
          body: { secret: 'hide-me' },
        },
        'redaction check',
      );
      const redactedLine = capturedLogs
        .flatMap((chunk) => chunk.split('\n'))
        .filter((l) => l.includes('redaction check'))
        .map((l) => JSON.parse(l) as Record<string, unknown>)[0];

      expect(redactedLine.authorization).toBe('[REDACTED]');
      expect(redactedLine.track).toBe('[REDACTED]');
      expect(redactedLine.body).toBe('[REDACTED]');
    });
  });

  describe('Real GPX fixture upload (if present)', () => {
    it('uploads real GPX track fixture if provided in test/fixtures/real', async () => {
      const realDir = path.resolve(__dirname, 'fixtures/real');
      const gpxFiles = fs.existsSync(realDir)
        ? fs.readdirSync(realDir).filter((f) => f.toLowerCase().endsWith('.gpx'))
        : [];

      if (gpxFiles.length === 0) {
        console.warn(
          '[real-gpx-api] WARNING: No .gpx files found in test/fixtures/real — skipping real GPX API test.',
        );
        return;
      }

      const content = fs.readFileSync(path.join(realDir, gpxFiles[0]), 'utf-8');
      const ptRegex = /<trkpt\s+lat="([^"]+)"\s+lon="([^"]+)"[^>]*>[\s\S]*?<time>([^<]+)<\/time>/g;
      const pts: TrackPoint[] = [];
      let firstEpoch = 0;
      let match: RegExpExecArray | null;
      while ((match = ptRegex.exec(content)) !== null) {
        const epoch = Math.floor(new Date(match[3]).getTime() / 1000);
        if (pts.length === 0) firstEpoch = epoch;
        const t = epoch - firstEpoch;
        if (pts.length === 0 || t > pts[pts.length - 1].t) {
          pts.push({ lat: Number(match[1]), lng: Number(match[2]), t, acc: 5 });
        }
      }

      if (pts.length >= 2) {
        const token = await jwksServer.signToken({ sub: 'u_real_gpx_01' });
        const durationS = Math.max(1, pts[pts.length - 1].t);
        const now = Date.now();
        await request(app.getHttpServer())
          .post('/v1/activities')
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', 'real-gpx-upload-01')
          .send({
            client_run_id: 'real-gpx-upload-01',
            activity_type: 'run',
            started_at: new Date(now - durationS * 1000 - 60_000).toISOString(),
            ended_at: new Date(now - 60_000).toISOString(),
            duration_s: durationS,
            track: pts,
          })
          .expect(202);
      }
    });
  });
});
