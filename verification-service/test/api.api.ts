import { execSync } from 'child_process';
import * as path from 'path';
import { Writable } from 'stream';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import request from 'supertest';
import { configureApp } from '../src/app.setup';
import { generateAssessmentId } from '../src/common/ids/generate-id';
import { APP_LOGGER, createLogger } from '../src/common/logger/logger.factory';
import { PinoLoggerService } from '../src/common/logger/logger.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { JwksTestServer } from './helpers/jwks-test-server';

describe('Step 3 API: Public, Internal, Admin Endpoints, Role Matrix, IDOR & Redaction', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let jwksServer: JwksTestServer;
  let app: INestApplication;
  let prisma: PrismaService;
  const capturedLogs: string[] = [];

  const internalToken = 'api-test-internal-token';

  beforeAll(async () => {
    jwksServer = new JwksTestServer();
    await jwksServer.start();

    const [pg, rmq] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine')
        .withDatabase('verification_db')
        .withUsername('verification')
        .withPassword('verification_pass')
        .withStartupTimeout(120_000)
        .start(),
      new RabbitMQContainer('rabbitmq:3.13-management-alpine').withStartupTimeout(120_000).start(),
    ]);

    pgContainer = pg;
    rmqContainer = rmq;

    const databaseUrl = pg.getConnectionUri();
    const rabbitmqUrl = rmq.getAmqpUrl();

    execSync('npx prisma migrate deploy', {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
    });

    process.env['NODE_ENV'] = 'test';
    process.env['DATABASE_URL'] = databaseUrl;
    process.env['RABBITMQ_URL'] = rabbitmqUrl;
    process.env['IDENTITY_JWKS_URL'] = jwksServer.jwksUrl;
    process.env['INTERNAL_API_TOKEN'] = internalToken;
    process.env['ACTIVITY_SERVICE_URL'] = 'http://127.0.0.1:3002';
    process.env['ACTIVITY_SERVICE_TOKEN'] = 'act-token';
    process.env['RISK_CONFIG_PATH'] = path.resolve(__dirname, '../config/risk-config.json');
    process.env['DISABLE_RABBITMQ'] = 'true';

    const logDest = new Writable({
      write(chunk, _encoding, cb) {
        capturedLogs.push(chunk.toString('utf8'));
        cb();
      },
    });
    const testLogger = createLogger('debug', 'test', logDest);

    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_LOGGER)
      .useValue(testLogger)
      .overrideProvider(PinoLoggerService)
      .useValue(new PinoLoggerService(testLogger))
      .compile();

    app = moduleRef.createNestApplication({
      logger: new PinoLoggerService(testLogger),
    });
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaService);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await jwksServer?.stop();
    await Promise.all([pgContainer?.stop(), rmqContainer?.stop()]);
  });

  async function seedFlagged(params: {
    activityId: string;
    ownerId: string;
    ownerType?: 'user' | 'guest';
    createdAt?: Date;
    startedAt?: Date;
  }) {
    return prisma.assessment.create({
      data: {
        id: generateAssessmentId(),
        activityId: params.activityId,
        ownerId: params.ownerId,
        ownerType: params.ownerType ?? 'user',
        activityType: 'run',
        startedAt: params.startedAt ?? new Date('2026-12-01T06:00:00.000Z'),
        endedAt: new Date('2026-12-01T06:25:00.000Z'),
        distanceM: 5000,
        durationS: 1500,
        avgPaceSPerKm: 300,
        riskScore: 45,
        riskLevel: 'medium',
        signals: [{ code: 'SMOOTH_TRACK', weight: 30, detail: { measured: 0.1, threshold: 0.3 } }],
        analysis: { filtered_distance_m: 5000, avg_speed_ms: 3.33, lateral_noise_median_m: 0.1 },
        configVersion: 1,
        modelVersion: '2.0.0',
        verdict: 'flagged',
        reviewState: 'open',
        createdAt: params.createdAt ?? new Date(),
      },
    });
  }

  function adminHeaders(role: string, adminId = 'adm_1') {
    return {
      'x-internal-token': internalToken,
      'x-admin-id': adminId,
      'x-admin-role': role,
    };
  }

  it('runs appeal flow through HTTP, hides internal notes/reasons, and checks timeline', async () => {
    const assessment = await seedFlagged({ activityId: 'a_http_1', ownerId: 'u_http_1' });
    const userJwt = await jwksServer.signToken({ sub: 'u_http_1', sub_type: 'user' });
    const secretReason = 'CANARY_APPEAL_REASON_XYZ_991';
    const secretNote = 'CANARY_DECISION_NOTE_ABC_882';

    const createRes = await request(app.getHttpServer())
      .post('/v1/activities/a_http_1/appeal')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ reason: secretReason })
      .expect(201);

    const appealId = createRes.body.data.appeal_id as string;
    expect(createRes.body.error).toBeNull();
    expect(createRes.body.data.status).toBe('open');

    const getOpen = await request(app.getHttpServer())
      .get(`/v1/appeals/${appealId}`)
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);

    expect(getOpen.body.data.timeline.map((t: { stage: string }) => t.stage)).toEqual([
      'received',
      'in_review',
    ]);
    expect(JSON.stringify(getOpen.body)).not.toContain(secretReason);

    // Reviewer decides overturned via HTTP
    await request(app.getHttpServer())
      .post(`/admin/appeals/${appealId}/decision`)
      .set(adminHeaders('reviewer', 'adm_rev_1'))
      .send({ outcome: 'overturned', note: secretNote })
      .expect(200);

    const getDecided = await request(app.getHttpServer())
      .get(`/v1/appeals/${appealId}`)
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);

    expect(getDecided.body.data.status).toBe('overturned');
    expect(getDecided.body.data.timeline.map((t: { stage: string }) => t.stage)).toEqual([
      'received',
      'in_review',
      'decided',
    ]);
    expect(JSON.stringify(getDecided.body)).not.toContain(secretReason);
    expect(JSON.stringify(getDecided.body)).not.toContain(secretNote);
    expect(getDecided.body.data.decision_note).toBeUndefined();
    expect(getDecided.body.data.reason).toBeUndefined();

    // Internal verdict lookup reflects cleared outcome
    const internalVerdict = await request(app.getHttpServer())
      .get('/internal/activities/a_http_1/verdict')
      .set('X-Internal-Token', internalToken)
      .expect(200);

    expect(internalVerdict.body.data).toMatchObject({
      activity_id: 'a_http_1',
      assessment_id: assessment.id,
      verdict: 'flagged',
      review_state: 'decided',
      final_outcome: 'cleared',
    });
  });

  it('refuses guests on appeal creation (ACCOUNT_REQUIRED) and returns account_required on level-access', async () => {
    await seedFlagged({ activityId: 'a_guest_1', ownerId: 'g_http_1', ownerType: 'guest' });
    const guestJwt = await jwksServer.signToken({ sub: 'g_http_1', sub_type: 'guest' });

    const appealRes = await request(app.getHttpServer())
      .post('/v1/activities/a_guest_1/appeal')
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ reason: 'Guest attempting to submit an appeal' })
      .expect(403);
    expect(appealRes.body.error.code).toBe('ACCOUNT_REQUIRED');

    const levelRes = await request(app.getHttpServer())
      .get('/v1/me/level-access')
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(200);
    expect(levelRes.body.data).toEqual({
      levels_available: false,
      reason: 'account_required',
      blocked_until: null,
    });
  });

  it('prevents IDOR: user A cannot read or appeal user B resources', async () => {
    await seedFlagged({ activityId: 'a_idor_b', ownerId: 'u_idor_b' });
    const jwtA = await jwksServer.signToken({ sub: 'u_idor_a', sub_type: 'user' });
    const jwtB = await jwksServer.signToken({ sub: 'u_idor_b', sub_type: 'user' });

    const createdB = await request(app.getHttpServer())
      .post('/v1/activities/a_idor_b/appeal')
      .set('Authorization', `Bearer ${jwtB}`)
      .send({ reason: 'User B submitting valid appeal' })
      .expect(201);

    const appealB = createdB.body.data.appeal_id as string;

    const readByA = await request(app.getHttpServer())
      .get(`/v1/appeals/${appealB}`)
      .set('Authorization', `Bearer ${jwtA}`)
      .expect(404);
    expect(readByA.body.error.code).toBe('NOT_FOUND');

    const appealByA = await request(app.getHttpServer())
      .post('/v1/activities/a_idor_b/appeal')
      .set('Authorization', `Bearer ${jwtA}`)
      .send({ reason: 'User A attempting IDOR appeal' })
      .expect(404);
    expect(appealByA.body.error.code).toBe('NOT_FOUND');
  });

  it('refuses user JWT on internal and admin routes and validates admin headers', async () => {
    const userJwt = await jwksServer.signToken({ sub: 'u_jwt_1', sub_type: 'user' });

    await request(app.getHttpServer())
      .get('/internal/users/u_jwt_1/level-access')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(401);

    await request(app.getHttpServer())
      .get('/internal/activities/a_missing/verdict')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(401);

    await request(app.getHttpServer())
      .get('/admin/reviews')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(401);

    // Missing X-Admin-Id
    const missingId = await request(app.getHttpServer())
      .get('/admin/reviews')
      .set({ 'x-internal-token': internalToken, 'x-admin-role': 'reviewer' })
      .expect(403);
    expect(missingId.body.error.code).toBe('ADMIN_ROLE_REQUIRED');

    // Missing X-Admin-Role
    const missingRole = await request(app.getHttpServer())
      .get('/admin/reviews')
      .set({ 'x-internal-token': internalToken, 'x-admin-id': 'adm_1' })
      .expect(403);
    expect(missingRole.body.error.code).toBe('ADMIN_ROLE_REQUIRED');

    // Invalid X-Admin-Role
    const badRole = await request(app.getHttpServer())
      .get('/admin/reviews')
      .set(adminHeaders('moderator'))
      .expect(403);
    expect(badRole.body.error.code).toBe('ADMIN_ROLE_REQUIRED');
  });

  it('enforces the full admin role matrix, oldest-first review pagination, and no coordinates in detail', async () => {
    const older = await seedFlagged({
      activityId: 'a_role_1',
      ownerId: 'u_role_1',
      createdAt: new Date('2026-11-01T01:00:00.000Z'),
      startedAt: new Date('2026-11-01T01:00:00.000Z'),
    });
    const newer = await seedFlagged({
      activityId: 'a_role_2',
      ownerId: 'u_role_1',
      createdAt: new Date('2026-11-02T01:00:00.000Z'),
      startedAt: new Date('2026-11-02T01:00:00.000Z'),
    });

    // Oldest-first pagination
    const page1 = await request(app.getHttpServer())
      .get('/admin/reviews?status=open&limit=1')
      .set(adminHeaders('support'))
      .expect(200);
    expect(page1.body.data.items).toHaveLength(1);
    expect(page1.body.data.items[0].assessment_id).toBe(older.id);
    expect(page1.body.data.has_more).toBe(true);

    // Detail view for reviewer/support contains signals, analysis, config_version, history, no coordinates
    const detail = await request(app.getHttpServer())
      .get(`/admin/reviews/${newer.id}`)
      .set(adminHeaders('reviewer'))
      .expect(200);
    expect(detail.body.data).toMatchObject({
      assessment_id: newer.id,
      config_version: 1,
    });
    expect(detail.body.data.signals).toHaveLength(1);
    expect(detail.body.data.last_5_assessments.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(detail.body.data)).not.toContain('coordinates');
    expect(JSON.stringify(detail.body.data)).not.toContain('"lat"');

    // Note required check on review decision
    const noNote = await request(app.getHttpServer())
      .post(`/admin/reviews/${older.id}/decision`)
      .set(adminHeaders('reviewer'))
      .send({ outcome: 'confirmed_suspicious' })
      .expect(422);
    expect(noNote.body.error.code).toBe('NOTE_REQUIRED');

    // Support CANNOT decide reviews or appeals -> 403 ADMIN_ROLE_REQUIRED
    const supReview = await request(app.getHttpServer())
      .post(`/admin/reviews/${older.id}/decision`)
      .set(adminHeaders('support'))
      .send({ outcome: 'cleared', note: 'Support trying to decide' })
      .expect(403);
    expect(supReview.body.error.code).toBe('ADMIN_ROLE_REQUIRED');

    const supAppeal = await request(app.getHttpServer())
      .post('/admin/appeals/ap_nonexistent/decision')
      .set(adminHeaders('support'))
      .send({ outcome: 'overturned', note: 'Support trying appeal' })
      .expect(403);
    expect(supAppeal.body.error.code).toBe('ADMIN_ROLE_REQUIRED');

    // Reviewer CANNOT unblock levels -> 403 ADMIN_ROLE_REQUIRED
    const revUnblock = await request(app.getHttpServer())
      .post('/admin/users/u_role_1/unblock-levels')
      .set(adminHeaders('reviewer'))
      .send({ note: 'Reviewer trying unblock' })
      .expect(403);
    expect(revUnblock.body.error.code).toBe('ADMIN_ROLE_REQUIRED');

    // Reviewer CAN read appeals & risk profile & decide reviews
    await request(app.getHttpServer())
      .get('/admin/appeals')
      .set(adminHeaders('reviewer'))
      .expect(200);
    await request(app.getHttpServer())
      .get('/admin/users/u_role_1/risk-profile')
      .set(adminHeaders('reviewer'))
      .expect(200);
    await request(app.getHttpServer())
      .post(`/admin/reviews/${older.id}/decision`)
      .set(adminHeaders('reviewer'))
      .send({ outcome: 'cleared', note: 'Reviewer cleared oldest review' })
      .expect(200);

    // Support CAN read reviews/appeals/risk-profile & unblock
    await request(app.getHttpServer())
      .get('/admin/users/u_role_1/risk-profile')
      .set(adminHeaders('support'))
      .expect(200);
    await request(app.getHttpServer())
      .post('/admin/users/u_role_1/unblock-levels')
      .set(adminHeaders('support'))
      .send({ note: 'Support unblocking user' })
      .expect(200);

    // super_admin CAN do everything (decide review + unblock)
    await request(app.getHttpServer())
      .post(`/admin/reviews/${newer.id}/decision`)
      .set(adminHeaders('super_admin'))
      .send({ outcome: 'confirmed_suspicious', note: 'Super admin confirmed' })
      .expect(200);
    await request(app.getHttpServer())
      .post('/admin/users/u_role_1/unblock-levels')
      .set(adminHeaders('super_admin'))
      .send({ note: 'Super admin unblocking' })
      .expect(200);
  });

  it('overturning a confirmed run via HTTP decrements counter and lifts block when dropping to limit', async () => {
    const userId = 'u_overturn_http';
    const userJwt = await jwksServer.signToken({ sub: userId, sub_type: 'user' });
    const a1 = await seedFlagged({ activityId: 'a_ov_1', ownerId: userId });
    const a2 = await seedFlagged({ activityId: 'a_ov_2', ownerId: userId });
    const a3 = await seedFlagged({ activityId: 'a_ov_3', ownerId: userId });

    for (const assessment of [a1, a2, a3]) {
      await request(app.getHttpServer())
        .post(`/admin/reviews/${assessment.id}/decision`)
        .set(adminHeaders('reviewer'))
        .send({ outcome: 'confirmed_suspicious', note: 'Confirmed suspicious run' })
        .expect(200);
    }

    const blockedMe = await request(app.getHttpServer())
      .get('/v1/me/level-access')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    expect(blockedMe.body.data.levels_available).toBe(false);
    expect(blockedMe.body.data.reason).toBe('suspicious_limit');

    const appealRes = await request(app.getHttpServer())
      .post('/v1/activities/a_ov_3/appeal')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ reason: 'CANARY_OVERTURN_REASON_771' })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/admin/appeals/${appealRes.body.data.appeal_id}/decision`)
      .set(adminHeaders('reviewer'))
      .send({ outcome: 'overturned', note: 'CANARY_OVERTURN_NOTE_772' })
      .expect(200);

    const unblockedMe = await request(app.getHttpServer())
      .get('/v1/me/level-access')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    expect(unblockedMe.body.data).toEqual({
      levels_available: true,
      reason: null,
      blocked_until: null,
    });

    const internalAccess = await request(app.getHttpServer())
      .get(`/internal/users/${userId}/level-access`)
      .set('X-Internal-Token', internalToken)
      .expect(200);
    expect(internalAccess.body.data).toMatchObject({
      user_id: userId,
      levels_available: true,
      blocked: false,
      confirmed_count: 2,
      blocked_until: null,
    });
  });

  it('logs contain no coordinates, decision notes, or appeal reasons', () => {
    const joined = capturedLogs.join('\n');
    expect(joined).not.toContain('CANARY_APPEAL_REASON_XYZ_991');
    expect(joined).not.toContain('CANARY_DECISION_NOTE_ABC_882');
    expect(joined).not.toContain('CANARY_OVERTURN_REASON_771');
    expect(joined).not.toContain('CANARY_OVERTURN_NOTE_772');
  });
});
