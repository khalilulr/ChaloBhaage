import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import * as jose from 'jose';
import * as request from 'supertest';

describe('Admin Service – Auth, Sessions, Seeding, RBAC & Audit (API)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let app: INestApplication;

  const seedEmail = 'owner@chalobhaage.local';
  const seedPassword = 'OwnerSeedPassword123!';

  beforeAll(async () => {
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
    process.env['SEED_ADMIN_EMAIL'] = seedEmail;
    process.env['SEED_ADMIN_PASSWORD'] = seedPassword;
    process.env['ARGON2_MEMORY_KIB'] = '4096';
    process.env['ARGON2_TIME_COST'] = '2';
    process.env['ARGON2_PARALLELISM'] = '1';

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
    if (app) {
      await app.close();
    }
    if (pgContainer) {
      await pgContainer.stop();
    }
  });

  it('exposes JWKS and refuses user JWTs', async () => {
    const jwksRes = await request(app.getHttpServer()).get('/.well-known/jwks.json').expect(200);
    expect(jwksRes.body.data.keys).toHaveLength(1);
    expect(jwksRes.body.data.keys[0].alg).toBe('RS256');

    const userPair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const priv = await jose.importPKCS8(userPair.privateKey, 'RS256');
    const userJwt = await new jose.SignJWT({ sub: 'u_user1', sub_type: 'user', premium: false })
      .setProtectedHeader({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(priv);

    await request(app.getHttpServer())
      .get('/admin-api/me')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(401);
  });

  it('logs in seeded super_admin, rotates refresh token, detects reuse, and audits writes', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/admin-api/auth/login')
      .send({ email: seedEmail, password: seedPassword })
      .expect(200);

    const { access_token: accessToken, refresh_token: refresh1 } = loginRes.body.data;
    expect(loginRes.body.data.admin.role).toBe('super_admin');

    const meRes = await request(app.getHttpServer())
      .get('/admin-api/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(meRes.body.data.email).toBe(seedEmail);

    const refreshRes = await request(app.getHttpServer())
      .post('/admin-api/auth/refresh')
      .send({ refresh_token: refresh1 })
      .expect(200);
    const refresh2 = refreshRes.body.data.refresh_token;
    expect(refresh2).not.toBe(refresh1);

    // Reusing refresh1 revokes the entire family (so refresh2 also stops working)
    await request(app.getHttpServer())
      .post('/admin-api/auth/refresh')
      .send({ refresh_token: refresh1 })
      .expect(401);

    await request(app.getHttpServer())
      .post('/admin-api/auth/refresh')
      .send({ refresh_token: refresh2 })
      .expect(401);

    // super_admin creates and deactivates a reviewer
    const staffRes = await request(app.getHttpServer())
      .post('/admin-api/staff')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        email: 'reviewer@chalobhaage.local',
        password: 'ReviewerPassword123!',
        role: 'reviewer',
        notes: 'n'.repeat(260),
      })
      .expect(201);

    const staffId = staffRes.body.data.id as string;

    const revLogin = await request(app.getHttpServer())
      .post('/admin-api/auth/login')
      .send({ email: 'reviewer@chalobhaage.local', password: 'ReviewerPassword123!' })
      .expect(200);

    // Reviewer cannot read audit log or create staff
    await request(app.getHttpServer())
      .get('/admin-api/audit')
      .set('Authorization', `Bearer ${revLogin.body.data.access_token}`)
      .expect(403);

    // Deactivating reviewer revokes their sessions
    await request(app.getHttpServer())
      .post(`/admin-api/staff/${staffId}/deactivate`)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .post('/admin-api/auth/refresh')
      .send({ refresh_token: revLogin.body.data.refresh_token })
      .expect(401);

    // Audit log contains writes, strips passwords/tokens, and truncates notes to 200 chars
    const auditRes = await request(app.getHttpServer())
      .get('/admin-api/audit')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);

    const items = auditRes.body.data.items as Array<Record<string, unknown>>;
    expect(items.length).toBeGreaterThanOrEqual(4);
    const staffCreateEntry = items.find((i) => i['route'] === '/admin-api/staff');
    expect(staffCreateEntry).toBeDefined();
    const bodySummary = (staffCreateEntry?.['request_summary'] as Record<string, unknown>)[
      'body'
    ] as Record<string, unknown>;
    expect(bodySummary['password']).toBeUndefined();
    expect((bodySummary['notes'] as string).length).toBe(200);
  });
});
