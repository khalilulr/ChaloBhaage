import { execSync } from 'child_process';
import * as path from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import * as request from 'supertest';
import { ErrorCode } from '../src/common/errors/error-codes';
import { generateDefaultSnapshot } from '../src/domain/default-snapshot';
import type { ConfigLifecycleService } from '../src/modules/config/config-lifecycle.service';
import type { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(120_000);

const INTERNAL_TOKEN = 'api-test-internal-token-12345';

describe('Config Service HTTP API (Supertest + Testcontainers Postgres)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let app: INestApplication;
  let prisma: PrismaService;
  let lifecycle: ConfigLifecycleService;

  const adminHeaders = (role: string, adminId = 'adm_test_1', token = INTERNAL_TOKEN) => ({
    'x-internal-token': token,
    'x-admin-id': adminId,
    'x-admin-role': role,
  });

  beforeAll(async () => {
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('config_db')
      .withUsername('config')
      .withPassword('config_pass')
      .start();

    const databaseUrl = pgContainer.getConnectionUri();
    const serviceRoot = path.resolve(__dirname, '..');
    execSync('npx prisma migrate deploy', {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
    });

    process.env['NODE_ENV'] = 'test';
    process.env['DISABLE_RABBITMQ'] = 'true';
    process.env['DISABLE_SCHEDULER'] = 'true';
    process.env['DISABLE_CONFIG_SEED'] = 'true';
    process.env['DATABASE_URL'] = databaseUrl;
    process.env['RABBITMQ_URL'] = 'amqp://guest:guest@localhost:5679';
    process.env['IDENTITY_JWKS_URL'] = 'http://localhost:3001/.well-known/jwks.json';
    process.env['INTERNAL_API_TOKEN'] = INTERNAL_TOKEN;

    const { AppModule } = await import('../src/app.module');
    const { configureApp } = await import('../src/app.setup');
    const { ConfigLifecycleService: LifecycleCls } =
      await import('../src/modules/config/config-lifecycle.service');
    const { PrismaService: PrismaCls } = await import('../src/prisma/prisma.service');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaCls);
    lifecycle = app.get(LifecycleCls);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (pgContainer) {
      await pgContainer.stop();
    }
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "config_versions", "config_drafts", "audit_log", "outbox", "processed_events" RESTART IDENTITY CASCADE',
    );
    await lifecycle.seedIfEmpty();
  });

  it('GET /health/live and GET /metrics return 200', async () => {
    const liveRes = await request(app.getHttpServer()).get('/health/live').expect(200);
    expect(liveRes.body.data).toEqual({ status: 'ok', service: 'config-service' });

    const metricsRes = await request(app.getHttpServer()).get('/metrics').expect(200);
    expect(metricsRes.text).toContain('config_http_requests_total');
  });

  it('GET /v1/config returns public fields, ETag, Cache-Control, and 304 on matching If-None-Match', async () => {
    const res1 = await request(app.getHttpServer()).get('/v1/config').expect(200);
    expect(res1.headers['etag']).toBe('"1"');
    expect(res1.headers['cache-control']).toContain('max-age=');
    expect(res1.body.error).toBeNull();
    expect(res1.body.data).toMatchObject({
      version: 1,
      coin_skip_ceiling: 10,
      premium_only_last_levels: 2,
      max_levels_per_skip: 1,
      tie_window_m: 10,
      disconnect_hold_s: 30,
    });
    expect(Array.isArray(res1.body.data.shop_items)).toBe(true);

    // Non-matching If-None-Match -> 200 with full body
    const nonMatchRes = await request(app.getHttpServer())
      .get('/v1/config')
      .set('If-None-Match', '"999"')
      .expect(200);
    expect(nonMatchRes.headers['etag']).toBe('"1"');
    expect(nonMatchRes.body.data.version).toBe(1);

    // Matching If-None-Match -> 304 without body, preserving ETag and Cache-Control
    const res304 = await request(app.getHttpServer())
      .get('/v1/config')
      .set('If-None-Match', '"1"')
      .expect(304);
    expect(res304.headers['etag']).toBe('"1"');
    expect(res304.headers['cache-control']).toContain('max-age=');
    expect(res304.text).toBe('');

    // Weak ETag also matches
    await request(app.getHttpServer()).get('/v1/config').set('If-None-Match', 'W/"1"').expect(304);

    // Publish v2 -> stale ETag returns 200 with new version and new ETag
    await request(app.getHttpServer())
      .post('/admin/config/publish')
      .set(adminHeaders('config_admin'))
      .send({ summary: 'Publish version 2' })
      .expect(201);

    const res2 = await request(app.getHttpServer())
      .get('/v1/config')
      .set('If-None-Match', '"1"')
      .expect(200);
    expect(res2.headers['etag']).toBe('"2"');
    expect(res2.body.data.version).toBe(2);
  });

  it('Internal endpoints require X-Internal-Token and hide future scheduled versions until effective_at', async () => {
    // Missing or wrong token -> 401
    for (const reqPromise of [
      request(app.getHttpServer()).get('/internal/config/version'),
      request(app.getHttpServer())
        .get('/internal/config/version')
        .set('x-internal-token', 'wrong-token'),
      request(app.getHttpServer()).get('/internal/config/snapshot'),
      request(app.getHttpServer())
        .get('/internal/config/snapshot?version=1')
        .set('x-internal-token', 'wrong-token'),
    ]) {
      const errRes = await reqPromise.expect(401);
      expect(errRes.body.error.code).toBe(ErrorCode.UNAUTHENTICATED);
    }

    // Schedule v2 in the future
    const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const pubRes = await request(app.getHttpServer())
      .post('/admin/config/publish')
      .set(adminHeaders('config_admin'))
      .send({ summary: 'Scheduled future v2', effective_at: futureIso })
      .expect(201);
    expect(pubRes.body.data.version).toBe(2);

    // Public and internal still see v1 only
    const pubLatest = await request(app.getHttpServer()).get('/v1/config').expect(200);
    expect(pubLatest.body.data.version).toBe(1);

    const intVer = await request(app.getHttpServer())
      .get('/internal/config/version')
      .set('x-internal-token', INTERNAL_TOKEN)
      .expect(200);
    expect(intVer.body.data.version).toBe(1);

    const intSnapLatest = await request(app.getHttpServer())
      .get('/internal/config/snapshot')
      .set('x-internal-token', INTERNAL_TOKEN)
      .expect(200);
    expect(intSnapLatest.body.data.version).toBe(1);

    // Explicit ?version=2 is refused (404) before effective_at
    const intSnapFuture = await request(app.getHttpServer())
      .get('/internal/config/snapshot?version=2')
      .set('x-internal-token', INTERNAL_TOKEN)
      .expect(404);
    expect(intSnapFuture.body.error.code).toBe(ErrorCode.NOT_FOUND);

    // Invalid ?version= query -> 422
    const invalidVerRes = await request(app.getHttpServer())
      .get('/internal/config/snapshot?version=abc')
      .set('x-internal-token', INTERNAL_TOKEN)
      .expect(422);
    expect(invalidVerRes.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);

    // Move v2 effective_at to the past to simulate time passing
    await prisma.configVersion.update({
      where: { version: 2 },
      data: { effective_at: new Date(Date.now() - 1000) },
    });

    const intVerNow = await request(app.getHttpServer())
      .get('/internal/config/version')
      .set('x-internal-token', INTERNAL_TOKEN)
      .expect(200);
    expect(intVerNow.body.data.version).toBe(2);

    const intSnapNow = await request(app.getHttpServer())
      .get('/internal/config/snapshot?version=2')
      .set('x-internal-token', INTERNAL_TOKEN)
      .expect(200);
    expect(intSnapNow.body.data.version).toBe(2);
  });

  it('enforces full admin role matrix across every admin endpoint', async () => {
    const defaults = generateDefaultSnapshot();

    const adminEndpoints: Array<{
      method: 'get' | 'put' | 'post';
      path: string;
      body?: unknown;
      okStatus: number;
    }> = [
      { method: 'get', path: '/admin/config/draft', okStatus: 200 },
      {
        method: 'put',
        path: '/admin/config/shop_items',
        body: defaults.shop_items,
        okStatus: 200,
      },
      { method: 'post', path: '/admin/config/validate', okStatus: 200 },
      {
        method: 'post',
        path: '/admin/config/publish',
        body: { summary: 'Role matrix publish' },
        okStatus: 201,
      },
      { method: 'get', path: '/admin/config/versions', okStatus: 200 },
      { method: 'get', path: '/admin/config/versions/1', okStatus: 200 },
      {
        method: 'post',
        path: '/admin/config/rollback',
        body: { version: 1, summary: 'Role matrix rollback' },
        okStatus: 201,
      },
      { method: 'get', path: '/admin/audit?limit=10&offset=0', okStatus: 200 },
    ];

    for (const ep of adminEndpoints) {
      // Missing headers -> 401
      const noHeaders = await request(app.getHttpServer())
        [ep.method](ep.path)
        .send(ep.body as object);
      expect(noHeaders.status).toBe(401);
      expect(noHeaders.body.error.code).toBe(ErrorCode.UNAUTHENTICATED);

      const missingAdminId = await request(app.getHttpServer())
        [ep.method](ep.path)
        .set({ 'x-internal-token': INTERNAL_TOKEN, 'x-admin-role': 'config_admin' })
        .send(ep.body as object);
      expect(missingAdminId.status).toBe(401);

      const missingRole = await request(app.getHttpServer())
        [ep.method](ep.path)
        .set({ 'x-internal-token': INTERNAL_TOKEN, 'x-admin-id': 'adm_1' })
        .send(ep.body as object);
      expect(missingRole.status).toBe(401);

      // Disallowed roles -> 403 ADMIN_ROLE_REQUIRED
      for (const badRole of ['support', 'reviewer', 'user']) {
        const forbidden = await request(app.getHttpServer())
          [ep.method](ep.path)
          .set(adminHeaders(badRole))
          .send(ep.body as object);
        expect(forbidden.status).toBe(403);
        expect(forbidden.body.error.code).toBe(ErrorCode.ADMIN_ROLE_REQUIRED);
      }

      // Allowed roles -> okStatus
      for (const goodRole of ['config_admin', 'super_admin']) {
        const ok = await request(app.getHttpServer())
          [ep.method](ep.path)
          .set(adminHeaders(goodRole))
          .send(ep.body as object);
        expect(ok.status).toBe(ep.okStatus);
      }
    }
  });

  it('draft, validate, invalid publish 422 error list, rollback, and paginated audit work end-to-end', async () => {
    const defaults = generateDefaultSnapshot();

    // Bad section name -> 422
    const badSectionRes = await request(app.getHttpServer())
      .put('/admin/config/unknown_section')
      .set(adminHeaders('config_admin'))
      .send([])
      .expect(422);
    expect(badSectionRes.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);

    // Save cross-section invalid settings draft (passes settings section check, fails full publish)
    const invalidSettings = {
      ...defaults.settings,
      coin_skip_ceiling: 13,
      walk_tier_cap: 'missing_tier',
    };
    await request(app.getHttpServer())
      .put('/admin/config/settings')
      .set(adminHeaders('config_admin'))
      .send(invalidSettings)
      .expect(200);

    // Validate returns valid: false with errors
    const valRes = await request(app.getHttpServer())
      .post('/admin/config/validate')
      .set(adminHeaders('config_admin'))
      .expect(200);
    expect(valRes.body.data.valid).toBe(false);
    expect(valRes.body.data.errors.length).toBeGreaterThanOrEqual(2);

    // Summary too short (< 5 chars) -> 422
    const shortSummaryRes = await request(app.getHttpServer())
      .post('/admin/config/publish')
      .set(adminHeaders('config_admin'))
      .send({ summary: 'abc' })
      .expect(422);
    expect(shortSummaryRes.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);

    // Publish with invalid merged draft -> 422 with list of validation errors
    const badPubRes = await request(app.getHttpServer())
      .post('/admin/config/publish')
      .set(adminHeaders('config_admin'))
      .send({ summary: 'Attempt invalid publish' })
      .expect(422);
    expect(badPubRes.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(Array.isArray(badPubRes.body.error.details)).toBe(true);
    expect(badPubRes.body.error.details.map((d: { rule: string }) => d.rule)).toEqual(
      expect.arrayContaining(['coin_skip_ceiling', 'walk_tier_cap']),
    );

    // Fix settings draft and update shop_items, then publish v2
    await request(app.getHttpServer())
      .put('/admin/config/settings')
      .set(adminHeaders('config_admin'))
      .send(defaults.settings)
      .expect(200);

    const newShop = [
      { id: 'theme_dusk', type: 'card_theme', name: 'Dusk', price: 200 },
      ...defaults.shop_items.slice(1),
    ];
    await request(app.getHttpServer())
      .put('/admin/config/shop_items')
      .set(adminHeaders('super_admin'))
      .send(newShop)
      .expect(200);

    const pub2 = await request(app.getHttpServer())
      .post('/admin/config/publish')
      .set(adminHeaders('config_admin'))
      .send({ summary: 'Increase Dusk price to 200' })
      .expect(201);
    expect(pub2.body.data.version).toBe(2);

    // Version lookup & 404
    await request(app.getHttpServer())
      .get('/admin/config/versions/2')
      .set(adminHeaders('config_admin'))
      .expect(200);
    await request(app.getHttpServer())
      .get('/admin/config/versions/999')
      .set(adminHeaders('config_admin'))
      .expect(404);

    // Rollback to version 1 -> creates version 3
    const rbRes = await request(app.getHttpServer())
      .post('/admin/config/rollback')
      .set(adminHeaders('super_admin'))
      .send({ version: 1, summary: 'Rollback Dusk price to 150' })
      .expect(201);
    expect(rbRes.body.data.version).toBe(3);
    expect(rbRes.body.data.snapshot.shop_items[0].price).toBe(150);

    // Rollback unknown version -> 404
    const rb404 = await request(app.getHttpServer())
      .post('/admin/config/rollback')
      .set(adminHeaders('super_admin'))
      .send({ version: 999, summary: 'Rollback missing version' })
      .expect(404);
    expect(rb404.body.error.code).toBe(ErrorCode.NOT_FOUND);

    // Paginated audit log verifies all writes were audited
    const auditPage1 = await request(app.getHttpServer())
      .get('/admin/audit?limit=3&offset=0')
      .set(adminHeaders('config_admin'))
      .expect(200);
    expect(auditPage1.body.data.items).toHaveLength(3);
    expect(auditPage1.body.data.limit).toBe(3);
    expect(auditPage1.body.data.offset).toBe(0);
    expect(auditPage1.body.data.total).toBeGreaterThanOrEqual(6);

    const auditAll = await request(app.getHttpServer())
      .get('/admin/audit?limit=50&offset=0')
      .set(adminHeaders('config_admin'))
      .expect(200);
    expect(auditAll.body.data.items.map((a: { action: string }) => a.action)).toEqual(
      expect.arrayContaining(['config.seed', 'draft.update', 'config.publish', 'config.rollback']),
    );
  });
});
