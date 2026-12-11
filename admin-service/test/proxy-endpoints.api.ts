import { execFileSync } from 'child_process';
import * as http from 'http';
import * as path from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import * as request from 'supertest';

describe('Admin Service – Step 2 Proxy Endpoints against Stub Servers (API)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let app: INestApplication;
  let stubServer: http.Server;
  let stubUrl: string;
  const recordedCalls: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: unknown;
  }> = [];
  let stubMode: 'ok' | 'wallet_limit' | 'timeout' = 'ok';

  beforeAll(async () => {
    stubServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : undefined;
        recordedCalls.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          headers: req.headers,
          body,
        });

        if (stubMode === 'timeout') {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200);
              res.end('{}');
            }
          }, 800);
          return;
        }

        if (stubMode === 'wallet_limit') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: null,
              error: {
                code: 'ADMIN_ROLE_REQUIRED',
                message: 'Adjustments above 500 require super_admin role.',
                details: null,
                trace_id: '',
              },
            }),
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ok: true, path: req.url }, error: null }));
      });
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
    process.env['DOWNSTREAM_TIMEOUT_MS'] = '250';
    process.env['VERIFICATION_URL'] = stubUrl;
    process.env['VERIFICATION_TOKEN'] = 'ver-secret';
    process.env['WALLET_URL'] = stubUrl;
    process.env['WALLET_TOKEN'] = 'wal-secret';
    process.env['SUBSCRIPTION_URL'] = stubUrl;
    process.env['SUBSCRIPTION_TOKEN'] = 'sub-secret';
    process.env['CONFIG_URL'] = stubUrl;
    process.env['CONFIG_TOKEN'] = 'cfg-secret';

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

  it('forwards headers, enforces RBAC, passes through errors, handles timeouts, and audits Postgres rows', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/admin-api/auth/login')
      .send({ email: 'super@chalobhaage.local', password: 'SuperSeedPass123!' })
      .expect(200);
    const superToken = loginRes.body.data.access_token as string;
    const superId = loginRes.body.data.admin.id as string;

    await request(app.getHttpServer())
      .post('/admin-api/reviews/asmt_9/decision')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ outcome: 'cleared', note: 'Clean telemetry' })
      .expect(200);

    expect(recordedCalls[0].url).toBe('/admin/reviews/asmt_9/decision');
    expect(recordedCalls[0].headers['x-internal-token']).toBe('ver-secret');
    expect(recordedCalls[0].headers['x-admin-id']).toBe(superId);
    expect(recordedCalls[0].headers['x-admin-role']).toBe('super_admin');

    stubMode = 'wallet_limit';
    const passthrough = await request(app.getHttpServer())
      .post('/admin-api/users/u_77/adjust-coins')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ delta: 900, note: 'Passthrough test' })
      .expect(403);
    expect(passthrough.body.error.code).toBe('ADMIN_ROLE_REQUIRED');

    stubMode = 'timeout';
    const timeoutRes = await request(app.getHttpServer())
      .post('/admin-api/config/publish')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ summary: 'Timeout test publish' })
      .expect(502);
    expect(timeoutRes.body.error.code).toBe('UPSTREAM_UNAVAILABLE');

    const auditRes = await request(app.getHttpServer())
      .get('/admin-api/audit')
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);
    const items = auditRes.body.data.items as Array<Record<string, unknown>>;
    expect(items.some((i) => i['target'] === 'u_77' && i['status'] === 403)).toBe(true);
    expect(
      items.some((i) => i['route'] === '/admin-api/config/publish' && i['status'] === 502),
    ).toBe(true);
  });
});
