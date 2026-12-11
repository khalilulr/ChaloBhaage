import * as crypto from 'crypto';
import * as http from 'http';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Admin, AdminAudit, AdminRole } from '@prisma/client';
import * as jose from 'jose';
import * as request from 'supertest';
import { AdminAuditRepository, CreateAuditEntry } from '../repositories/admin-audit.repository';
import { AdminRepository } from '../repositories/admin.repository';
import { AdminSessionRepository } from '../repositories/admin-session.repository';
import { PrismaService } from '../prisma/prisma.service';
import { TokenService } from '../domain/token/token.service';

interface StubCall {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

interface StubServerHandle {
  url: string;
  calls: StubCall[];
  setHandler: (
    fn: (req: http.IncomingMessage, res: http.ServerResponse, body: unknown) => void,
  ) => void;
  close: () => Promise<void>;
}

async function startStubServer(): Promise<StubServerHandle> {
  const calls: StubCall[] = [];
  let customHandler:
    ((req: http.IncomingMessage, res: http.ServerResponse, body: unknown) => void) | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown = undefined;
      if (raw.length > 0) {
        try {
          parsedBody = JSON.parse(raw);
        } catch {
          parsedBody = raw;
        }
      }
      calls.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: parsedBody,
      });

      if (customHandler) {
        customHandler(req, res, parsedBody);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { ok: true, path: req.url }, error: null }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    setHandler: (fn) => {
      customHandler = fn;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Admin Proxy Endpoints against stub downstream servers', () => {
  let app: INestApplication;
  let tokenService: TokenService;
  let verificationStub: StubServerHandle;
  let walletStub: StubServerHandle;
  let subscriptionStub: StubServerHandle;
  let configStub: StubServerHandle;

  const auditRows: AdminAudit[] = [];
  const adminsById = new Map<string, Admin>();

  const tokens: Record<AdminRole, string> = {
    reviewer: '',
    support: '',
    config_admin: '',
    super_admin: '',
  };

  beforeAll(async () => {
    verificationStub = await startStubServer();
    walletStub = await startStubServer();
    subscriptionStub = await startStubServer();
    configStub = await startStubServer();

    process.env['NODE_ENV'] = 'test';
    process.env['DISABLE_RABBITMQ'] = 'true';
    process.env['DISABLE_ADMIN_SEED'] = 'true';
    process.env['DATABASE_URL'] = 'postgresql://stub:stub@localhost:5432/stub';
    process.env['RABBITMQ_URL'] = 'amqp://guest:guest@localhost:5672';
    process.env['DOWNSTREAM_TIMEOUT_MS'] = '250';
    process.env['VERIFICATION_URL'] = verificationStub.url;
    process.env['VERIFICATION_TOKEN'] = 'ver-tok';
    process.env['WALLET_URL'] = walletStub.url;
    process.env['WALLET_TOKEN'] = 'wal-tok';
    process.env['SUBSCRIPTION_URL'] = subscriptionStub.url;
    process.env['SUBSCRIPTION_TOKEN'] = 'sub-tok';
    process.env['CONFIG_URL'] = configStub.url;
    process.env['CONFIG_TOKEN'] = 'cfg-tok';

    const roles: AdminRole[] = ['reviewer', 'support', 'config_admin', 'super_admin'];
    for (const role of roles) {
      const id = `adm_${role}`;
      adminsById.set(id, {
        id,
        email: `${role}@chalobhaage.local`,
        password_hash: 'h',
        role,
        active: true,
        last_login_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      });
    }

    const mockAdminRepo = {
      count: jest.fn().mockResolvedValue(4),
      findById: jest.fn().mockImplementation(async (id: string) => adminsById.get(id) ?? null),
      findByEmail: jest.fn().mockResolvedValue(null),
      findAllPublic: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateLastLogin: jest.fn(),
      deactivate: jest.fn(),
    };

    const mockAuditRepo = {
      create: jest.fn().mockImplementation(async (entry: CreateAuditEntry) => {
        const row: AdminAudit = {
          id: entry.id,
          admin_id: entry.adminId,
          role: entry.role,
          method: entry.method,
          route: entry.route,
          target: entry.target,
          request_summary: entry.requestSummary as AdminAudit['request_summary'],
          status: entry.status,
          at: new Date(),
        };
        auditRows.push(row);
        return row;
      }),
      findMany: jest.fn().mockImplementation(async () => ({
        items: [...auditRows].reverse(),
        total: auditRows.length,
      })),
    };

    const { AppModule } = await import('../app.module');
    const { configureApp } = await import('../app.setup');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue({
        $connect: async () => undefined,
        $disconnect: async () => undefined,
        ping: async () => undefined,
      })
      .overrideProvider(AdminRepository)
      .useValue(mockAdminRepo)
      .overrideProvider(AdminSessionRepository)
      .useValue({})
      .overrideProvider(AdminAuditRepository)
      .useValue(mockAuditRepo)
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    tokenService = app.get(TokenService);
    for (const role of roles) {
      tokens[role] = await tokenService.generateAccessToken({ sub: `adm_${role}`, role });
    }
  });

  afterAll(async () => {
    if (app) await app.close();
    await Promise.all([
      verificationStub.close(),
      walletStub.close(),
      subscriptionStub.close(),
      configStub.close(),
    ]);
  });

  beforeEach(() => {
    verificationStub.calls.length = 0;
    walletStub.calls.length = 0;
    subscriptionStub.calls.length = 0;
    configStub.calls.length = 0;
    auditRows.length = 0;
    verificationStub.setHandler(() => undefined);
    walletStub.setHandler(() => undefined);
    subscriptionStub.setHandler(() => undefined);
    configStub.setHandler(() => undefined);

    // Restore default 200 behavior
    for (const stub of [verificationStub, walletStub, subscriptionStub, configStub]) {
      stub.setHandler((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ok: true, url: req.url }, error: null }));
      });
    }
  });

  it('forwards review and appeal endpoints with token headers and ignores spoofed body admin_id', async () => {
    await request(app.getHttpServer())
      .get('/admin-api/reviews?status=open&limit=10')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(200);

    expect(verificationStub.calls[0].url).toBe('/admin/reviews?status=open&limit=10');
    expect(verificationStub.calls[0].headers['x-internal-token']).toBe('ver-tok');
    expect(verificationStub.calls[0].headers['x-admin-id']).toBe('adm_reviewer');
    expect(verificationStub.calls[0].headers['x-admin-role']).toBe('reviewer');

    await request(app.getHttpServer())
      .get('/admin-api/reviews/asmt_1')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(200);
    expect(verificationStub.calls[1].url).toBe('/admin/reviews/asmt_1');

    await request(app.getHttpServer())
      .post('/admin-api/reviews/asmt_1/decision')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .send({
        outcome: 'cleared',
        note: 'Verified split telemetry looks clean',
        admin_id: 'adm_spoofed',
        role: 'super_admin',
      })
      .expect(200);

    const decisionCall = verificationStub.calls[2];
    expect(decisionCall.url).toBe('/admin/reviews/asmt_1/decision');
    expect(decisionCall.headers['x-admin-id']).toBe('adm_reviewer');
    expect(decisionCall.headers['x-admin-role']).toBe('reviewer');
    expect(decisionCall.body).toEqual({
      outcome: 'cleared',
      note: 'Verified split telemetry looks clean',
    });

    await request(app.getHttpServer())
      .get('/admin-api/appeals')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(200);
    expect(verificationStub.calls[3].url).toBe('/admin/appeals');

    await request(app.getHttpServer())
      .post('/admin-api/appeals/ap_1/decision')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .send({ outcome: 'overturned', note: 'GPS drift confirmed on hill route' })
      .expect(200);
    expect(verificationStub.calls[4].url).toBe('/admin/appeals/ap_1/decision');

    expect(auditRows.some((a) => a.target === 'asmt_1' && a.status === 200)).toBe(true);
    expect(auditRows.some((a) => a.target === 'ap_1' && a.status === 200)).toBe(true);
  });

  it('proxies user actions and passes through wallet support limit error without swallowing', async () => {
    await request(app.getHttpServer())
      .post('/admin-api/users/u_42/unblock-levels')
      .set('Authorization', `Bearer ${tokens.support}`)
      .send({ note: 'Manual support unblock approved' })
      .expect(200);
    expect(verificationStub.calls[0].url).toBe('/admin/users/u_42/unblock-levels');
    expect(verificationStub.calls[0].headers['x-admin-role']).toBe('support');

    walletStub.setHandler((req, res, body) => {
      const b = body as { delta: number };
      if (req.headers['x-admin-role'] !== 'super_admin' && Math.abs(b.delta) > 500) {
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
      res.end(JSON.stringify({ data: { balance: 1500 }, error: null }));
    });

    // Support within limit succeeds
    await request(app.getHttpServer())
      .post('/admin-api/users/u_42/adjust-coins')
      .set('Authorization', `Bearer ${tokens.support}`)
      .send({ delta: 250, note: 'Compensation for downtime' })
      .expect(200);
    expect(walletStub.calls[0].headers['x-internal-token']).toBe('wal-tok');

    // Support above wallet limit receives passthrough 403 ADMIN_ROLE_REQUIRED AND writes audit row
    const failRes = await request(app.getHttpServer())
      .post('/admin-api/users/u_42/adjust-coins')
      .set('Authorization', `Bearer ${tokens.support}`)
      .send({ delta: 1000, note: 'Exceeds support cap test' })
      .expect(403);
    expect(failRes.body.error.code).toBe('ADMIN_ROLE_REQUIRED');
    expect(auditRows.some((a) => a.target === 'u_42' && a.status === 403)).toBe(true);

    // super_admin succeeds above limit
    await request(app.getHttpServer())
      .post('/admin-api/users/u_42/adjust-coins')
      .set('Authorization', `Bearer ${tokens.super_admin}`)
      .send({ delta: 1000, note: 'Super admin large adjustment' })
      .expect(200);

    // super_admin grant & revoke premium
    await request(app.getHttpServer())
      .post('/admin-api/users/u_42/grant-premium')
      .set('Authorization', `Bearer ${tokens.super_admin}`)
      .send({ days: 30, note: 'Promo grant for runner' })
      .expect(200);
    expect(subscriptionStub.calls[0].url).toBe('/admin/subscriptions/grant');
    expect(subscriptionStub.calls[0].body).toEqual({
      user_id: 'u_42',
      days: 30,
      note: 'Promo grant for runner',
    });

    await request(app.getHttpServer())
      .post('/admin-api/users/u_42/revoke-premium')
      .set('Authorization', `Bearer ${tokens.super_admin}`)
      .send({ note: 'Chargeback revocation' })
      .expect(200);
    expect(subscriptionStub.calls[1].url).toBe('/admin/subscriptions/revoke');
    expect(subscriptionStub.calls[1].body).toEqual({
      user_id: 'u_42',
      note: 'Chargeback revocation',
    });
  });

  it('proxies all config endpoints to config-service with config_admin and super_admin', async () => {
    await request(app.getHttpServer())
      .get('/admin-api/config/draft')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .expect(200);
    expect(configStub.calls[0].url).toBe('/admin/config/draft');
    expect(configStub.calls[0].headers['x-internal-token']).toBe('cfg-tok');

    await request(app.getHttpServer())
      .put('/admin-api/config/coin_rates')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .send({ coins_per_km: 12 })
      .expect(200);
    expect(configStub.calls[1].url).toBe('/admin/config/coin_rates');

    await request(app.getHttpServer())
      .post('/admin-api/config/validate')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .send({})
      .expect(200);
    expect(configStub.calls[2].url).toBe('/admin/config/validate');

    await request(app.getHttpServer())
      .post('/admin-api/config/publish')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .send({ summary: 'Raise coins per km', effective_at: '2026-12-20T00:00:00Z' })
      .expect(200);
    expect(configStub.calls[3].url).toBe('/admin/config/publish');

    await request(app.getHttpServer())
      .get('/admin-api/config/versions')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .expect(200);
    expect(configStub.calls[4].url).toBe('/admin/config/versions');

    await request(app.getHttpServer())
      .post('/admin-api/config/rollback')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .send({ version: 2, summary: 'Rollback bad rate change' })
      .expect(200);
    expect(configStub.calls[5].url).toBe('/admin/config/rollback');

    await request(app.getHttpServer())
      .get('/admin-api/config/audit?limit=25&offset=0')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .expect(200);
    expect(configStub.calls[6].url).toBe('/admin/audit?limit=25&offset=0');

    expect(auditRows.some((a) => a.target === 'coin_rates' && a.status === 200)).toBe(true);
  });

  it('enforces role matrix per endpoint and rejects user JWTs', async () => {
    // reviewer cannot touch wallet, config, or premium (stub never receives reviewer call)
    await request(app.getHttpServer())
      .post('/admin-api/users/u_1/adjust-coins')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .send({ delta: 10, note: 'Reviewer cannot touch wallet' })
      .expect(403);
    expect(walletStub.calls).toHaveLength(0);

    await request(app.getHttpServer())
      .get('/admin-api/config/draft')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(403);
    await request(app.getHttpServer())
      .post('/admin-api/users/u_1/grant-premium')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .send({ days: 7, note: 'Not allowed' })
      .expect(403);

    // support cannot decide reviews or grant premium
    await request(app.getHttpServer())
      .post('/admin-api/reviews/asmt_1/decision')
      .set('Authorization', `Bearer ${tokens.support}`)
      .send({ outcome: 'approve', note: 'Not allowed' })
      .expect(403);
    await request(app.getHttpServer())
      .post('/admin-api/users/u_1/grant-premium')
      .set('Authorization', `Bearer ${tokens.support}`)
      .send({ days: 7, note: 'Not allowed' })
      .expect(403);

    // config_admin cannot adjust coins or unblock levels
    await request(app.getHttpServer())
      .post('/admin-api/users/u_1/adjust-coins')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .send({ delta: 10, note: 'Not allowed' })
      .expect(403);

    // user JWT refused
    const userPair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const priv = await jose.importPKCS8(userPair.privateKey, 'RS256');
    const userJwt = await new jose.SignJWT({ sub: 'u_1', sub_type: 'user', premium: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(priv);

    await request(app.getHttpServer())
      .get('/admin-api/reviews')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(401);
  });

  it('requires 5..500 char notes and returns 502 UPSTREAM_UNAVAILABLE on downstream timeout', async () => {
    await request(app.getHttpServer())
      .post('/admin-api/reviews/asmt_1/decision')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .send({ outcome: 'approve', note: 'abc' })
      .expect(422);

    await request(app.getHttpServer())
      .post('/admin-api/users/u_1/adjust-coins')
      .set('Authorization', `Bearer ${tokens.support}`)
      .send({ delta: 10 })
      .expect(422);

    verificationStub.setHandler((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('{}');
        }
      }, 600);
    });

    const timeoutRes = await request(app.getHttpServer())
      .post('/admin-api/users/u_99/unblock-levels')
      .set('Authorization', `Bearer ${tokens.support}`)
      .send({ note: 'Testing timeout audit row' })
      .expect(502);

    expect(timeoutRes.body.error.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(auditRows.some((a) => a.target === 'u_99' && a.status === 502)).toBe(true);
  });
});
