import * as http from 'http';
import { Writable } from 'stream';
import { gzipSync } from 'zlib';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Admin, AdminAudit, AdminRole } from '@prisma/client';
import * as request from 'supertest';
import { createLogger, APP_LOGGER } from '../common/logger/logger.factory';
import { AppLoggerService } from '../common/logger/logger.service';
import { TokenService } from '../domain/token/token.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  AdminAuditRepository,
  AuditListFilter,
  CreateAuditEntry,
} from '../repositories/admin-audit.repository';
import { AdminRepository } from '../repositories/admin.repository';
import { AdminSessionRepository } from '../repositories/admin-session.repository';

interface StubCall {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

interface StubHandle {
  url: string;
  calls: StubCall[];
  setHandler: (fn: (req: http.IncomingMessage, res: http.ServerResponse) => void) => void;
  close: () => Promise<void>;
}

async function startStub(): Promise<StubHandle> {
  const calls: StubCall[] = [];
  let fn: ((req: http.IncomingMessage, res: http.ServerResponse) => void) | null = null;
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers });
    if (fn) {
      fn(req, res);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { ok: true }, error: null }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    setHandler: (next) => {
      fn = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Step 3 – Users Aggregation, Route Endpoint, Overview & Audit Filters', () => {
  let app: INestApplication;
  let tokenService: TokenService;
  let verificationStub: StubHandle;
  let activityStub: StubHandle;
  let walletStub: StubHandle;
  let progressionStub: StubHandle;
  let subscriptionStub: StubHandle;
  let configStub: StubHandle;

  const logChunks: string[] = [];
  const auditRows: AdminAudit[] = [];
  const adminsById = new Map<string, Admin>();
  const tokens: Record<AdminRole, string> = {
    reviewer: '',
    support: '',
    config_admin: '',
    super_admin: '',
  };

  beforeAll(async () => {
    verificationStub = await startStub();
    activityStub = await startStub();
    walletStub = await startStub();
    progressionStub = await startStub();
    subscriptionStub = await startStub();
    configStub = await startStub();

    process.env['NODE_ENV'] = 'test';
    process.env['DISABLE_RABBITMQ'] = 'true';
    process.env['DISABLE_ADMIN_SEED'] = 'true';
    process.env['DATABASE_URL'] = 'postgresql://stub:stub@localhost:5432/stub';
    process.env['RABBITMQ_URL'] = 'amqp://guest:guest@localhost:5672';
    process.env['DOWNSTREAM_TIMEOUT_MS'] = '400';
    process.env['MAX_TRACK_DOWNLOAD_BYTES'] = '204800';
    process.env['MAX_TRACK_UNCOMPRESSED_BYTES'] = '1048576';
    process.env['VERIFICATION_URL'] = verificationStub.url;
    process.env['VERIFICATION_TOKEN'] = 'ver-tok';
    process.env['ACTIVITY_URL'] = activityStub.url;
    process.env['ACTIVITY_TOKEN'] = 'act-tok';
    process.env['WALLET_URL'] = walletStub.url;
    process.env['WALLET_TOKEN'] = 'wal-tok';
    process.env['PROGRESSION_URL'] = progressionStub.url;
    process.env['PROGRESSION_TOKEN'] = 'prog-tok';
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

    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        logChunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const pinoLogger = createLogger('info', 'test', logStream);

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
      findMany: jest.fn().mockImplementation(async (filter: AuditListFilter) => {
        const filtered = auditRows
          .filter((r) => (!filter.adminId ? true : r.admin_id === filter.adminId))
          .filter((r) => (!filter.route ? true : r.route === filter.route))
          .filter((r) => (!filter.from ? true : r.at >= filter.from))
          .filter((r) => (!filter.to ? true : r.at <= filter.to))
          .sort((a, b) => b.at.getTime() - a.at.getTime());
        return {
          items: filtered.slice(filter.offset, filter.offset + filter.limit),
          total: filtered.length,
        };
      }),
    };

    const { AppModule } = await import('../app.module');
    const { configureApp } = await import('../app.setup');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_LOGGER)
      .useValue(pinoLogger)
      .overrideProvider(AppLoggerService)
      .useValue(new AppLoggerService(pinoLogger))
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
    app.useLogger(new AppLoggerService(pinoLogger));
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
      activityStub.close(),
      walletStub.close(),
      progressionStub.close(),
      subscriptionStub.close(),
      configStub.close(),
    ]);
  });

  beforeEach(() => {
    for (const stub of [
      verificationStub,
      activityStub,
      walletStub,
      progressionStub,
      subscriptionStub,
      configStub,
    ]) {
      stub.calls.length = 0;
      stub.setHandler((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ok: true }, error: null }));
      });
    }
    auditRows.length = 0;
    logChunks.length = 0;
  });

  it('aggregates user profile in parallel and marks failing downstreams as unavailable', async () => {
    verificationStub.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { risk_level: 'medium', blocked: false }, error: null }));
    });
    walletStub.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { balance: 420 }, error: null }));
    });
    progressionStub.setHandler((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: null, error: { code: 'INTERNAL', message: 'boom' } }));
    });
    subscriptionStub.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { premium: true }, error: null }));
    });

    const res = await request(app.getHttpServer())
      .get('/admin-api/users/u_100')
      .set('Authorization', `Bearer ${tokens.support}`)
      .expect(200);

    expect(res.body.data).toEqual({
      user_id: 'u_100',
      risk_profile: { status: 'ok', data: { risk_level: 'medium', blocked: false } },
      wallet: { status: 'ok', data: { balance: 420 } },
      progression: { status: 'unavailable' },
      subscription: { status: 'ok', data: { premium: true } },
    });

    expect(verificationStub.calls[0].url).toBe('/admin/users/u_100/risk-profile');
    expect(walletStub.calls[0].url).toBe('/admin/wallets/u_100');
    expect(progressionStub.calls[0].url).toBe('/internal/users/u_100/progress');
    expect(subscriptionStub.calls[0].url).toBe('/admin/subscriptions/u_100');

    // Audited user profile read
    expect(
      auditRows.some((a) => a.method === 'GET' && a.target === 'u_100' && a.status === 200),
    ).toBe(true);

    // Role checks: reviewer and config_admin cannot read users/{id}
    await request(app.getHttpServer())
      .get('/admin-api/users/u_100')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/admin-api/users/u_100')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .expect(403);
  });

  it('fetches and simplifies route <= 500 points without logging coordinates, and handles missing/oversized tracks', async () => {
    verificationStub.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: { assessment_id: 'asmt_55', activity_id: 'a_55' },
          error: null,
        }),
      );
    });

    const rawPoints = Array.from({ length: 1200 }, (_, i) => ({
      lat: 12.9716 + i * 0.0001,
      lng: 77.5946 + (i % 2 === 0 ? 0.0004 : -0.0004),
      t: i,
    }));
    const gz = gzipSync(Buffer.from(JSON.stringify(rawPoints), 'utf8'));

    activityStub.setHandler((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      });
      res.end(gz);
    });

    const res = await request(app.getHttpServer())
      .get('/admin-api/reviews/asmt_55/route')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(200);

    expect(activityStub.calls[0].url).toBe('/internal/activities/a_55/track');
    expect(activityStub.calls[0].headers['x-internal-token']).toBe('act-tok');
    const pts = res.body.data.points as Array<[number, number]>;
    expect(Array.isArray(pts)).toBe(true);
    expect(pts.length).toBeLessThanOrEqual(500);
    expect(pts.length).toBeGreaterThanOrEqual(2);

    // Ensure no coordinates appear in logs or admin_audit
    const allLogs = logChunks.join('\n');
    expect(allLogs).not.toContain('12.9716');
    expect(allLogs).not.toContain('77.5946');
    const auditSerialized = JSON.stringify(auditRows);
    expect(auditSerialized).not.toContain('12.9716');
    expect(auditSerialized).not.toContain('77.5946');
    expect(auditRows.some((a) => a.target === 'asmt_55' && a.status === 200)).toBe(true);

    // Missing track returns 404 TRACK_NOT_AVAILABLE
    activityStub.setHandler((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: null, error: { code: 'NOT_FOUND', message: 'missing' } }));
    });
    const missingRes = await request(app.getHttpServer())
      .get('/admin-api/reviews/asmt_55/route')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(404);
    expect(missingRes.body.error.code).toBe('TRACK_NOT_AVAILABLE');

    // Oversized downloaded track returns 413 TRACK_TOO_LARGE
    activityStub.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(Buffer.alloc(250_000, 'a'));
    });
    const tooLargeRes = await request(app.getHttpServer())
      .get('/admin-api/reviews/asmt_55/route')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(413);
    expect(tooLargeRes.body.error.code).toBe('TRACK_TOO_LARGE');

    // support & config_admin cannot read route
    await request(app.getHttpServer())
      .get('/admin-api/reviews/asmt_55/route')
      .set('Authorization', `Bearer ${tokens.support}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/admin-api/reviews/asmt_55/route')
      .set('Authorization', `Bearer ${tokens.config_admin}`)
      .expect(403);
  });

  it('builds best-effort overview with partial failures and restricts disallowed downstream role calls', async () => {
    const oldDate = new Date(Date.now() - 120_000).toISOString();
    verificationStub.setHandler((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.startsWith('/admin/reviews')) {
        res.end(
          JSON.stringify({
            data: { items: [{ assessment_id: 'a1', created_at: oldDate }], has_more: false },
            error: null,
          }),
        );
      } else {
        res.end(JSON.stringify({ data: { items: [] }, error: null }));
      }
    });
    walletStub.setHandler((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: null, error: { code: 'UNAVAILABLE', message: 'down' } }));
    });
    configStub.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            items: [
              { version: 1, effective_at: '2026-12-01T00:00:00Z' },
              { version: 3, effective_at: '2026-12-10T00:00:00Z' },
            ],
          },
          error: null,
        }),
      );
    });

    const superRes = await request(app.getHttpServer())
      .get('/admin-api/overview')
      .set('Authorization', `Bearer ${tokens.super_admin}`)
      .expect(200);

    expect(superRes.body.data.reviews.status).toBe('ok');
    expect(superRes.body.data.reviews.open_count).toBe(1);
    expect(superRes.body.data.reviews.oldest_age_seconds).toBeGreaterThanOrEqual(100);
    expect(superRes.body.data.appeals.status).toBe('ok');
    expect(superRes.body.data.appeals.open_count).toBe(0);
    expect(superRes.body.data.reconciliation).toEqual({ status: 'unavailable' });
    expect(superRes.body.data.config).toEqual({
      status: 'ok',
      current_version: 3,
      effective_at: '2026-12-10T00:00:00Z',
    });

    // Reviewer can call /overview without ever hitting wallet or config
    walletStub.calls.length = 0;
    configStub.calls.length = 0;
    const revRes = await request(app.getHttpServer())
      .get('/admin-api/overview')
      .set('Authorization', `Bearer ${tokens.reviewer}`)
      .expect(200);
    expect(revRes.body.data.reviews.status).toBe('ok');
    expect(revRes.body.data.reconciliation).toEqual({ status: 'unavailable' });
    expect(revRes.body.data.config).toEqual({ status: 'unavailable' });
    expect(walletStub.calls).toHaveLength(0);
    expect(configStub.calls).toHaveLength(0);
  });

  it('filters and paginates audit log by admin_id, route, from, to (super_admin only)', async () => {
    const t1 = new Date('2026-12-10T10:00:00Z');
    const t2 = new Date('2026-12-10T11:00:00Z');
    const t3 = new Date('2026-12-10T12:00:00Z');

    auditRows.push(
      {
        id: 'aud_1',
        admin_id: 'adm_reviewer',
        role: 'reviewer',
        method: 'POST',
        route: '/admin-api/reviews/:assessment_id/decision',
        target: 'a1',
        request_summary: {},
        status: 200,
        at: t1,
      },
      {
        id: 'aud_2',
        admin_id: 'adm_support',
        role: 'support',
        method: 'GET',
        route: '/admin-api/users/:id',
        target: 'u1',
        request_summary: {},
        status: 200,
        at: t2,
      },
      {
        id: 'aud_3',
        admin_id: 'adm_support',
        role: 'support',
        method: 'POST',
        route: '/admin-api/users/:id/adjust-coins',
        target: 'u1',
        request_summary: {},
        status: 200,
        at: t3,
      },
    );

    const res = await request(app.getHttpServer())
      .get(
        '/admin-api/audit?admin_id=adm_support&route=/admin-api/users/:id&from=2026-12-10T10:30:00Z&to=2026-12-10T11:30:00Z&limit=10&offset=0',
      )
      .set('Authorization', `Bearer ${tokens.super_admin}`)
      .expect(200);

    expect(res.body.data.total).toBe(1);
    expect(res.body.data.items[0].id).toBe('aud_2');

    // Invalid date range rejected
    await request(app.getHttpServer())
      .get('/admin-api/audit?from=2026-12-11T00:00:00Z&to=2026-12-10T00:00:00Z')
      .set('Authorization', `Bearer ${tokens.super_admin}`)
      .expect(422);

    // Non-super_admin rejected
    await request(app.getHttpServer())
      .get('/admin-api/audit')
      .set('Authorization', `Bearer ${tokens.support}`)
      .expect(403);
  });
});
