if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as jose from 'jose';
import * as request from 'supertest';
import type { ProgressionConfig } from '../src/common/config/progression-config.types';
import { ErrorCode } from '../src/common/errors/error-codes';
import type { SkipRecoveryJob } from '../src/modules/jobs/skip-recovery.job';
import type { LevelsService } from '../src/modules/levels/levels.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { TransactionHelper } from '../src/prisma/transaction.helper';

jest.setTimeout(180_000);

describe('Step 2 Levels API & Skip Saga Integration (PostgreSQL + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let jwksServer: http.Server;
  let configServer: http.Server;
  let verificationServer: http.Server;
  let walletServer: http.Server;

  let app: INestApplication;
  let prisma: PrismaService;
  let txHelper: TransactionHelper;
  let levelsService: LevelsService;
  let recoveryJob: SkipRecoveryJob;
  let privateKey: jose.KeyLike;

  let configReachable = false; // Intentionally unreachable at startup to verify fallback + /health/live!
  let verificationMode: 'allow' | 'block' | 'fail' = 'allow';
  let walletMode: 'ok' | 'insufficient' | 'timeout' | 'delay_ok' = 'ok';
  let walletDebitCalls = 0;
  let walletRefundCalls = 0;
  let onWalletDebitHook: (() => Promise<void>) | null = null;
  const walletLedgerByKey = new Map<string, { ledger_id: string; balance: number }>();

  const originalEnv = { ...process.env };

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    const sampleCfg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../config/progression-config.json'), 'utf-8'),
    ) as ProgressionConfig;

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

    configServer = http.createServer((req, res) => {
      if (!configReachable) {
        res.writeHead(503);
        res.end();
        return;
      }
      if (req.url === '/internal/config/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: sampleCfg, error: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    verificationServer = http.createServer((req, res) => {
      if (verificationMode === 'fail') {
        res.writeHead(503);
        res.end();
        return;
      }
      const blocked = verificationMode === 'block';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            user_id: req.url?.split('/')[3] ?? 'u_1',
            levels_available: !blocked,
            blocked,
            blocked_until: null,
          },
          error: null,
        }),
      );
    });

    walletServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        void (async () => {
          const body = chunks.length
            ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
            : {};

          if (req.url === '/internal/debit') {
            walletDebitCalls += 1;
            if (onWalletDebitHook) {
              const hook = onWalletDebitHook;
              onWalletDebitHook = null;
              await hook();
            }
            if (walletMode === 'timeout') {
              await new Promise((r) => setTimeout(r, 600));
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({ data: { ledger_id: 'l_late', balance: 0, replayed: false } }),
              );
              return;
            }
            if (walletMode === 'delay_ok') {
              await new Promise((r) => setTimeout(r, 80));
            }
            if (walletMode === 'insufficient') {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  data: null,
                  error: { code: 'INSUFFICIENT_COINS', message: 'Insufficient coins' },
                }),
              );
              return;
            }
            const key = String(req.headers['idempotency-key'] ?? body.idempotency_key ?? '');
            const existing = walletLedgerByKey.get(key);
            if (existing) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ data: { ...existing, replayed: true }, error: null }));
              return;
            }
            const created = { ledger_id: `l_${walletDebitCalls}`, balance: 500 };
            walletLedgerByKey.set(key, created);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: { ...created, replayed: false }, error: null }));
            return;
          }

          if (req.url === '/internal/refund') {
            walletRefundCalls += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                data: { ledger_id: `lr_${walletRefundCalls}`, balance: 600, replayed: false },
                error: null,
              }),
            );
            return;
          }

          res.writeHead(404);
          res.end();
        })();
      });
    });

    await Promise.all([
      new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => configServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => verificationServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => walletServer.listen(0, '127.0.0.1', r)),
    ]);

    [pgContainer, rmqContainer] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').withStartupTimeout(180_000).start(),
      new RabbitMQContainer('rabbitmq:3.13-management-alpine').withStartupTimeout(180_000).start(),
    ]);

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
    const rmqUrl = rmqContainer.getAmqpUrl();

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.NODE_ENV = 'test';
    process.env.DISABLE_RABBITMQ = 'true';
    process.env.DATABASE_URL = dbUrl;
    process.env.RABBITMQ_URL = rmqUrl;
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${(jwksServer.address() as { port: number }).port}/.well-known/jwks.json`;
    process.env.INTERNAL_API_TOKEN = 'skip-integration-internal-token';
    process.env.CONFIG_SERVICE_URL = `http://127.0.0.1:${(configServer.address() as { port: number }).port}`;
    process.env.CONFIG_SERVICE_TOKEN = 'skip-integration-internal-token';
    process.env.CONFIG_TIMEOUT_MS = '300';
    process.env.CONFIG_RETRY_INTERVAL_MS = '200';
    process.env.CONFIG_FALLBACK_PATH = path.resolve(serviceRoot, 'config/progression-config.json');
    process.env.VERIFICATION_URL = `http://127.0.0.1:${(verificationServer.address() as { port: number }).port}`;
    process.env.VERIFICATION_TOKEN = 'skip-integration-internal-token';
    process.env.WALLET_URL = `http://127.0.0.1:${(walletServer.address() as { port: number }).port}`;
    process.env.WALLET_TOKEN = 'skip-integration-internal-token';
    process.env.HTTP_CLIENT_TIMEOUT_MS = '300';
    process.env.SKIP_RECOVERY_AGE_MS = '120000';

    const { AppModule } = await import('../src/app.module');
    const { configureApp } = await import('../src/app.setup');
    const { SkipRecoveryJob } = await import('../src/modules/jobs/skip-recovery.job');
    const { LevelsService } = await import('../src/modules/levels/levels.service');
    const { PrismaService } = await import('../src/prisma/prisma.service');
    const { TransactionHelper } = await import('../src/prisma/transaction.helper');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaService);
    txHelper = app.get(TransactionHelper);
    levelsService = app.get(LevelsService);
    recoveryJob = app.get(SkipRecoveryJob);
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await rmqContainer?.stop().catch(() => undefined);
    await pgContainer?.stop().catch(() => undefined);
    for (const s of [jwksServer, configServer, verificationServer, walletServer]) {
      if (s) {
        s.closeAllConnections();
        await new Promise<void>((r) => s.close(() => r()));
      }
    }
    process.env = originalEnv;
  });

  beforeEach(() => {
    verificationMode = 'allow';
    walletMode = 'ok';
    walletDebitCalls = 0;
    walletRefundCalls = 0;
    onWalletDebitHook = null;
    walletLedgerByKey.clear();
  });

  it('starts and serves /health/live even when config-service is unreachable at startup', async () => {
    const res = await request(app.getHttpServer()).get('/health/live').expect(200);
    expect(res.body.data).toEqual({ status: 'ok', service: 'progression-service' });
    configReachable = true;
  });

  it('returns GET /v1/levels with states, skip_block_reason, premium preview, and enforces ACCOUNT_REQUIRED / 503', async () => {
    const guestJwt = await signJwt('g_1', 'guest', false);
    const guestRes = await request(app.getHttpServer())
      .get('/v1/levels')
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(403);
    expect(guestRes.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    verificationMode = 'fail';
    const userJwt = await signJwt('u_levels_miss', 'user', false);
    const failRes = await request(app.getHttpServer())
      .get('/v1/levels')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(503);
    expect(failRes.body.error.code).toBe(ErrorCode.SERVICE_UNAVAILABLE);

    verificationMode = 'allow';
    const okRes = await request(app.getHttpServer())
      .get('/v1/levels')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    expect(okRes.body.data.current_level).toBe(1);
    expect(okRes.body.data.levels_available).toBe(true);
    const l4 = okRes.body.data.levels.find((l: { level: number }) => l.level === 4);
    expect(l4.premium_only).toBe(true);
    expect(l4.preview).toBe(true);
  });

  it('enforces all skip rules, error codes, saga success, replay, and 20 concurrent identical skips -> 1 debit', async () => {
    const jwt = await signJwt('u_skip_api', 'user', false);

    // MAX_SKIP_EXCEEDED (422)
    const maxErr = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${jwt}`)
      .set('Idempotency-Key', 'k-max')
      .send({ from_level: 1, levels: 4 })
      .expect(422);
    expect(maxErr.body.error.code).toBe(ErrorCode.MAX_SKIP_EXCEEDED);

    // LEVEL_MISMATCH (409)
    const mismatchErr = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${jwt}`)
      .set('Idempotency-Key', 'k-mismatch')
      .send({ from_level: 2, levels: 1 })
      .expect(409);
    expect(mismatchErr.body.error.code).toBe(ErrorCode.LEVEL_MISMATCH);

    // INSUFFICIENT_COINS (402)
    walletMode = 'insufficient';
    const insuffErr = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${jwt}`)
      .set('Idempotency-Key', 'k-insuff-api')
      .send({ from_level: 1, levels: 1 })
      .expect(402);
    expect(insuffErr.body.error.code).toBe(ErrorCode.INSUFFICIENT_COINS);

    // 20 concurrent identical skips -> 1 debit
    walletMode = 'delay_ok';
    walletDebitCalls = 0;
    const debitsBefore = walletDebitCalls;
    const concUserJwt = await signJwt('u_conc_api', 'user', false);
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app.getHttpServer())
          .post('/v1/levels/skip')
          .set('Authorization', `Bearer ${concUserJwt}`)
          .set('Idempotency-Key', 'k-conc-20')
          .send({ from_level: 1, levels: 2 }),
      ),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(walletDebitCalls - debitsBefore).toBe(1);
    expect(walletDebitCalls).toBe(1);
    const skipIds = new Set(responses.map((r) => r.body.data.skip_id));
    expect(skipIds.size).toBe(1);
    const firstSkipId = [...skipIds][0] as string;
    for (const r of responses) {
      expect(r.body.data).toMatchObject({
        skip_id: firstSkipId,
        from_level: 1,
        to_level: 3,
        levels: [1, 2],
        cost: 110,
        state: 'done',
        current_level: 3,
      });
    }
    const skipRows = await prisma.skip.findMany({ where: { idempotency_key: 'k-conc-20' } });
    expect(skipRows).toHaveLength(1);
    expect(skipRows[0]).toMatchObject({ id: firstSkipId, state: 'done' });
    const concRecords = await prisma.levelRecord.findMany({
      where: { user_id: 'u_conc_api', skip_id: firstSkipId },
      orderBy: { level_number: 'asc' },
    });
    expect(concRecords).toHaveLength(2);
    expect(concRecords.map((r) => ({ level: r.level_number, state: r.state }))).toEqual([
      { level: 1, state: 'skipped' },
      { level: 2, state: 'skipped' },
    ]);

    // Repeated key returns first result with no additional debit
    const replay = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${concUserJwt}`)
      .set('Idempotency-Key', 'k-conc-20')
      .send({ from_level: 1, levels: 2 })
      .expect(200);
    expect(replay.body.data.skip_id).toBe([...skipIds][0]);
    expect(walletDebitCalls).toBe(1);

    // Conflict on different payload with same key
    const conflict = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${concUserJwt}`)
      .set('Idempotency-Key', 'k-conc-20')
      .send({ from_level: 1, levels: 1 })
      .expect(409);
    expect(conflict.body.error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);

    // Skip level 3 -> 4 (cost 100), then level 4 is PREMIUM_REQUIRED (403)
    walletMode = 'ok';
    await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${concUserJwt}`)
      .set('Idempotency-Key', 'k-l3')
      .send({ from_level: 3, levels: 1 })
      .expect(200);

    const premErr = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${concUserJwt}`)
      .set('Idempotency-Key', 'k-l4')
      .send({ from_level: 4, levels: 1 })
      .expect(403);
    expect(premErr.body.error.code).toBe(ErrorCode.PREMIUM_REQUIRED);

    // Skipping never granted coins or badges
    const badges = await prisma.userBadge.findMany({ where: { user_id: 'u_conc_api' } });
    expect(badges).toHaveLength(0);
    const clearedEvents = await prisma.outbox.findMany({ where: { topic: 'level.cleared' } });
    expect(clearedEvents).toHaveLength(0);

    // Blocked user gets LEVELS_BLOCKED (403)
    const blkJwt = await signJwt('u_blk_api', 'user', false);
    verificationMode = 'block';
    const blkErr = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${blkJwt}`)
      .set('Idempotency-Key', 'k-blk')
      .send({ from_level: 1, levels: 1 })
      .expect(403);
    expect(blkErr.body.error.code).toBe(ErrorCode.LEVELS_BLOCKED);

    // Above ceiling (403)
    await prisma.userLevel.upsert({
      where: { user_id: 'u_ceil' },
      create: { user_id: 'u_ceil', current_level: 6 },
      update: { current_level: 6 },
    });
    verificationMode = 'allow';
    const ceilJwt = await signJwt('u_ceil', 'user', false);
    const ceilErr = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${ceilJwt}`)
      .set('Idempotency-Key', 'k-ceil')
      .send({ from_level: 6, levels: 1 })
      .expect(403);
    expect(ceilErr.body.error.code).toBe(ErrorCode.SKIP_ABOVE_CEILING);
  });

  it('recovers wallet timeouts and prevents clear vs skip race from corrupting current_level', async () => {
    // 1. Wallet timeout -> pending -> recovery job finishes
    const timeoutJwt = await signJwt('u_to_api', 'user', false);
    walletMode = 'timeout';
    await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${timeoutJwt}`)
      .set('Idempotency-Key', 'k-to-api')
      .send({ from_level: 1, levels: 1 })
      .expect(503);

    await prisma.skip.update({
      where: { idempotency_key: 'k-to-api' },
      data: { updated_at: new Date(Date.now() - 180_000) },
    });
    walletMode = 'ok';
    const rec = await recoveryJob.runSkipRecoveryJob(new Date());
    expect(rec.skipped).toBe(false);
    expect(rec.completed).toBe(1);
    expect(
      (await prisma.userLevel.findUnique({ where: { user_id: 'u_to_api' } }))?.current_level,
    ).toBe(2);

    // 2. Race: activity.verified clears L1 while skip debit is in flight -> skip refunds & current_level stays 2
    const raceJwt = await signJwt('u_race_api', 'user', false);
    onWalletDebitHook = async () => {
      await txHelper.runInTransaction(async (tx) => {
        await levelsService.handleActivityVerifiedInTx(tx, {
          activity_id: 'act_race_api_1',
          owner_id: 'u_race_api',
          owner_type: 'user',
          type: 'run',
          distance_m: 1200,
          duration_s: 500,
          trace_id: 'tr_race_api',
        });
      });
    };

    const raceRes = await request(app.getHttpServer())
      .post('/v1/levels/skip')
      .set('Authorization', `Bearer ${raceJwt}`)
      .set('Idempotency-Key', 'k-race-api')
      .send({ from_level: 1, levels: 2 })
      .expect(409);
    expect(raceRes.body.error.code).toBe(ErrorCode.LEVEL_MISMATCH);
    expect(walletRefundCalls).toBe(1);
    expect(
      (await prisma.userLevel.findUnique({ where: { user_id: 'u_race_api' } }))?.current_level,
    ).toBe(2);
    expect(
      (await prisma.skip.findUnique({ where: { idempotency_key: 'k-race-api' } }))?.state,
    ).toBe('refunded');
  });

  it('refunds wallet and marks skip refunded when DB finalization fails after successful debit', async () => {
    const { SkipService } = await import('../src/modules/levels/skip.service');
    const skipService = app.get(SkipService);
    const spy = jest
      .spyOn(skipService, 'finalizeDebitedSkip')
      .mockRejectedValueOnce(new Error('Simulated DB write failure'));

    const jwt = await signJwt('u_dbfail_api', 'user', false);
    try {
      const res = await request(app.getHttpServer())
        .post('/v1/levels/skip')
        .set('Authorization', `Bearer ${jwt}`)
        .set('Idempotency-Key', 'k-dbfail-api')
        .send({ from_level: 1, levels: 1 })
        .expect(503);

      expect(res.body.error.code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
      expect(walletDebitCalls).toBe(1);
      expect(walletRefundCalls).toBe(1);
      const skipRow = await prisma.skip.findUnique({
        where: { idempotency_key: 'k-dbfail-api' },
      });
      expect(skipRow?.state).toBe('refunded');
      const ul = await prisma.userLevel.findUnique({ where: { user_id: 'u_dbfail_api' } });
      expect(ul?.current_level).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});
