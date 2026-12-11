import { execFileSync } from 'child_process';
import * as http from 'http';
import * as path from 'path';
import { gzipSync } from 'zlib';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import * as request from 'supertest';

describe('Admin Service – Step 3 Aggregation, Route, Overview & Audit (API)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let app: INestApplication;
  let stubServer: http.Server;
  let stubUrl: string;

  beforeAll(async () => {
    const rawTrack = gzipSync(
      Buffer.from(
        JSON.stringify(
          Array.from({ length: 900 }, (_, i) => ({
            lat: 12.9 + i * 0.0001,
            lng: 77.5 + (i % 2 === 0 ? 0.0003 : -0.0003),
          })),
        ),
        'utf8',
      ),
    );

    stubServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/admin/reviews/asmt_api')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: { assessment_id: 'asmt_api', activity_id: 'a_api' },
            error: null,
          }),
        );
        return;
      }
      if (req.url === '/internal/activities/a_api/track') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(rawTrack);
        return;
      }
      if (req.url?.startsWith('/admin/reviews')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: { items: [{ assessment_id: 'a1', created_at: new Date().toISOString() }] },
            error: null,
          }),
        );
        return;
      }
      if (req.url?.startsWith('/admin/appeals')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { items: [] }, error: null }));
        return;
      }
      if (req.url === '/admin/reconciliation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { runs: [{ id: 'rec_1', mismatches: 0 }] }, error: null }));
        return;
      }
      if (req.url === '/admin/config/versions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { items: [{ version: 2 }] }, error: null }));
        return;
      }
      if (req.url === '/internal/users/u_api/progress') {
        res.writeHead(500);
        res.end('down');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { ok: true }, error: null }));
    });

    await new Promise<void>((resolve) => {
      stubServer.listen(0, '127.0.0.1', () => {
        const addr = stubServer.address();
        if (addr && typeof addr === 'object') {
          stubUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('admin_db')
      .withUsername('admin')
      .withPassword('admin_pass')
      .start();

    const dbUrl = pgContainer.getConnectionUri();
    process.env['NODE_ENV'] = 'test';
    process.env['DATABASE_URL'] = dbUrl;
    process.env['RABBITMQ_URL'] = 'amqp://guest:guest@localhost:5672';
    process.env['DISABLE_RABBITMQ'] = 'true';
    process.env['SEED_ADMIN_EMAIL'] = 'super@chalobhaage.local';
    process.env['SEED_ADMIN_PASSWORD'] = 'SuperSeedPass123!';
    process.env['ARGON2_MEMORY_KIB'] = '4096';
    process.env['ARGON2_TIME_COST'] = '2';
    process.env['ARGON2_PARALLELISM'] = '1';
    process.env['VERIFICATION_URL'] = stubUrl;
    process.env['VERIFICATION_TOKEN'] = 'ver-tok';
    process.env['ACTIVITY_URL'] = stubUrl;
    process.env['ACTIVITY_TOKEN'] = 'act-tok';
    process.env['WALLET_URL'] = stubUrl;
    process.env['WALLET_TOKEN'] = 'wal-tok';
    process.env['PROGRESSION_URL'] = stubUrl;
    process.env['PROGRESSION_TOKEN'] = 'prog-tok';
    process.env['SUBSCRIPTION_URL'] = stubUrl;
    process.env['SUBSCRIPTION_TOKEN'] = 'sub-tok';
    process.env['CONFIG_URL'] = stubUrl;
    process.env['CONFIG_TOKEN'] = 'cfg-tok';

    const prismaCli = path.resolve(__dirname, '../node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    const { AppModule } = await import('../src/app.module');
    const { configureApp } = await import('../src/app.setup');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    if (pgContainer) await pgContainer.stop();
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
  });

  it('aggregates user profile, simplifies route <= 500 points, serves overview, and filters Postgres audit', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/admin-api/auth/login')
      .send({ email: 'super@chalobhaage.local', password: 'SuperSeedPass123!' })
      .expect(200);
    const token = loginRes.body.data.access_token as string;
    const adminId = loginRes.body.data.admin.id as string;

    const userRes = await request(app.getHttpServer())
      .get('/admin-api/users/u_api')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(userRes.body.data.wallet.status).toBe('ok');
    expect(userRes.body.data.progression).toEqual({ status: 'unavailable' });

    const routeRes = await request(app.getHttpServer())
      .get('/admin-api/reviews/asmt_api/route')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(routeRes.body.data.points.length).toBeLessThanOrEqual(500);

    const overviewRes = await request(app.getHttpServer())
      .get('/admin-api/overview')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(overviewRes.body.data.config.current_version).toBe(2);

    const auditRes = await request(app.getHttpServer())
      .get(`/admin-api/audit?admin_id=${adminId}&route=/admin-api/users/:id`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(auditRes.body.data.items).toHaveLength(1);
    expect(auditRes.body.data.items[0].target).toBe('u_api');
  });
});
