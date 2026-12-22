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
import * as jose from 'jose';
import * as request from 'supertest';
import type { ProgressionConfig } from '../src/common/config/progression-config.types';
import { ErrorCode } from '../src/common/errors/error-codes';
import { addCalendarDays, toZonedDateString } from '../src/domain';
import type { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(180_000);

function makeEnvelope<T>(
  type: string,
  producer: string,
  payload: T,
  eventId = `ev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
) {
  return {
    event_id: eventId,
    type,
    version: 1,
    occurred_at: new Date().toISOString(),
    producer,
    trace_id: `tr_${eventId}`,
    payload,
  };
}

describe('Streak Calendar, Timezone, Concurrency & Wallet Compensation Integration (PostgreSQL)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let jwksServer: http.Server;
  let configServer: http.Server;
  let verificationServer: http.Server;
  let walletServer: http.Server;

  let app: INestApplication;
  let prisma: PrismaService;
  let privateKey: jose.KeyLike;

  const internalToken = 'streak-integration-token';
  const originalEnv = { ...process.env };

  // Stateful mock Wallet inventory per owner_id
  const walletInventory = new Map<string, number>();
  const walletUsedByKey = new Map<string, { ownerId: string; itemId: string }>();
  const walletUseCalls: Array<{ ownerId: string; key: string }> = [];
  const walletReleaseCalls: Array<{ key: string; reason?: string }> = [];

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'streak-test-key' })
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
      keys: [{ ...jwk, kid: 'streak-test-key', use: 'sig', alg: 'RS256' }],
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
      if (req.url === '/internal/config/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: sampleCfg, error: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    verificationServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            user_id: req.url?.split('/')[3] ?? 'u_1',
            levels_available: true,
            blocked: false,
            blocked_until: null,
          },
          error: null,
        }),
      );
    });

    walletServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

        if (reqUrl.pathname === '/internal/consumables/streak_freeze/inventory') {
          const ownerId = reqUrl.searchParams.get('owner_id') ?? '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: {
                shop_item_id: 'streak_freeze',
                price: 100,
                is_active: true,
                is_consumable: true,
                available: walletInventory.get(ownerId) ?? 0,
              },
              error: null,
            }),
          );
          return;
        }

        if (reqUrl.pathname === '/internal/consumables/use') {
          const key = String(req.headers['idempotency-key'] ?? '');
          const ownerId = String(body['owner_id'] ?? '');
          const itemId = String(body['item_id'] ?? 'streak_freeze');
          walletUseCalls.push({ ownerId, key });

          if (walletUsedByKey.has(key)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                data: {
                  usage_id: `cu_${key}`,
                  remaining_quantity: walletInventory.get(ownerId) ?? 0,
                  replayed: true,
                },
                error: null,
              }),
            );
            return;
          }

          const current = walletInventory.get(ownerId) ?? 0;
          if (current < 1) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                data: null,
                error: {
                  code: 'NO_FREEZES_AVAILABLE',
                  message: 'Insufficient consumable quantity',
                },
              }),
            );
            return;
          }

          walletInventory.set(ownerId, current - 1);
          walletUsedByKey.set(key, { ownerId, itemId });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: {
                usage_id: `cu_${key}`,
                remaining_quantity: current - 1,
                replayed: false,
              },
              error: null,
            }),
          );
          return;
        }

        if (reqUrl.pathname === '/internal/consumables/release') {
          const key = String(body['idempotency_key'] ?? '');
          const reason = typeof body['reason'] === 'string' ? body['reason'] : undefined;
          walletReleaseCalls.push({ key, reason });
          const existing = walletUsedByKey.get(key);
          if (existing) {
            walletUsedByKey.delete(key);
            walletInventory.set(existing.ownerId, (walletInventory.get(existing.ownerId) ?? 0) + 1);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                data: {
                  released: true,
                  replayed: false,
                  usage_id: `cu_${key}`,
                  remaining_quantity: walletInventory.get(existing.ownerId) ?? 0,
                },
                error: null,
              }),
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: { released: false, replayed: false, usage_id: null, remaining_quantity: null },
              error: null,
            }),
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ok: true }, error: null }));
      });
    });

    await Promise.all([
      new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => configServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => verificationServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => walletServer.listen(0, '127.0.0.1', r)),
    ]);

    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withStartupTimeout(120_000)
      .start();

    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;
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
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${(jwksServer.address() as { port: number }).port}/.well-known/jwks.json`;
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.CONFIG_SERVICE_URL = `http://127.0.0.1:${(configServer.address() as { port: number }).port}`;
    process.env.VERIFICATION_URL = `http://127.0.0.1:${(verificationServer.address() as { port: number }).port}`;
    process.env.WALLET_URL = `http://127.0.0.1:${(walletServer.address() as { port: number }).port}`;

    const { AppModule } = await import('../src/app.module');
    const { configureApp } = await import('../src/app.setup');
    const { PrismaService } = await import('../src/prisma/prisma.service');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await pgContainer?.stop().catch(() => undefined);
    for (const s of [jwksServer, configServer, verificationServer, walletServer]) {
      if (s) {
        s.closeAllConnections();
        await new Promise<void>((r) => s.close(() => r()));
      }
    }
    process.env = originalEnv;
  });

  it('migration 0004 up, down.sql, and re-up succeed cleanly', async () => {
    const baseUri = pgContainer.getConnectionUri();
    const migUrl = baseUri.replace(/\/[^/?]+(\?|$)/, '/streak_mig_verify$1');
    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    const schemaPath = path.join(serviceRoot, 'prisma/schema.prisma');
    const downPath = path.join(
      serviceRoot,
      'prisma/migrations/0004_streak_calendar_tz_and_freeze_uses/down.sql',
    );

    await prisma.$executeRawUnsafe('DROP DATABASE IF EXISTS "streak_mig_verify"');
    await prisma.$executeRawUnsafe('CREATE DATABASE "streak_mig_verify"');
    const { PrismaClient } = await import('@prisma/client');

    try {
      execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
        cwd: serviceRoot,
        env: { ...process.env, DATABASE_URL: migUrl },
        stdio: 'pipe',
      });

      const migPrisma = new PrismaClient({ datasources: { db: { url: migUrl } } });
      await migPrisma.$connect();
      try {
        const tablesBefore = await migPrisma.$queryRawUnsafe<Array<{ regclass: string | null }>>(
          `SELECT to_regclass('public.streak_freeze_uses')::text AS regclass`,
        );
        expect(tablesBefore[0].regclass).not.toBeNull();

        execFileSync(
          process.execPath,
          [prismaCli, 'db', 'execute', '--file', downPath, '--schema', schemaPath],
          {
            cwd: serviceRoot,
            env: { ...process.env, DATABASE_URL: migUrl },
            stdio: 'pipe',
          },
        );
        await migPrisma.$executeRawUnsafe(
          `DELETE FROM "_prisma_migrations" WHERE "migration_name" = '0004_streak_calendar_tz_and_freeze_uses'`,
        );

        const tablesAfterDown = await migPrisma.$queryRawUnsafe<Array<{ regclass: string | null }>>(
          `SELECT to_regclass('public.streak_freeze_uses')::text AS regclass`,
        );
        expect(tablesAfterDown[0].regclass).toBeNull();
      } finally {
        await migPrisma.$disconnect();
      }

      execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
        cwd: serviceRoot,
        env: { ...process.env, DATABASE_URL: migUrl },
        stdio: 'pipe',
      });
    } finally {
      await prisma.$executeRawUnsafe('DROP DATABASE IF EXISTS "streak_mig_verify"');
    }
  });

  it('serves empty 28-day calendar to guests and registered users consistently across /streak, /profile/me, /me/profile, and /levels', async () => {
    const guestJwt = await signJwt('g_streak_empty', 'guest');
    const guestRes = await request(app.getHttpServer())
      .get('/v1/streak')
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(200);

    expect(guestRes.body.data).toMatchObject({
      current_streak_days: 0,
      longest_streak_days: 0,
      week: { active_days: 0, total_days: 7 },
      timezone: 'UTC',
      freezes: {
        available: 0,
        freezable_dates: [],
        shop_item_id: 'streak_freeze',
        price: 100,
      },
    });
    expect(guestRes.body.data.calendar).toHaveLength(28);
    expect(guestRes.body.data.calendar[27].status).toBe('today_pending');

    const { ProgressionEventsHandler } =
      await import('../src/modules/events/progression-events.handler');
    const handler = app.get(ProgressionEventsHandler);

    const userId = 'u_consistency_1';
    const userJwt = await signJwt(userId, 'user');
    await request(app.getHttpServer())
      .patch('/v1/streak/timezone')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ timezone: 'Asia/Kolkata' })
      .expect(200);

    const istToday = toZonedDateString(new Date(), 'Asia/Kolkata');
    const istYesterday = addCalendarDays(istToday, -1);
    // Use 18:30Z on (istYesterday - 1) if we want 00:00 IST of istYesterday — test midnight IST bucketing explicitly:
    const yesterdayMidnightUtc = new Date(`${addCalendarDays(istYesterday, -1)}T18:30:00.000Z`);
    // That UTC instant is 00:00 IST on `istYesterday`, whereas UTC date is still yesterday-1!
    expect(toZonedDateString(yesterdayMidnightUtc, 'Asia/Kolkata')).toBe(istYesterday);

    await handler.handleEnvelope(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'act_tz_ist_1',
        owner_id: userId,
        owner_type: 'user',
        type: 'run',
        started_at: yesterdayMidnightUtc.toISOString(),
        distance_m: 3000,
        duration_s: 900,
        avg_pace_s_per_km: 300,
        best_km_s: 290,
        splits: [290, 300, 310],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );

    const [streakRes, meProfileRes, profileMeRes, levelsRes] = await Promise.all([
      request(app.getHttpServer())
        .get('/v1/streak')
        .set('Authorization', `Bearer ${userJwt}`)
        .expect(200),
      request(app.getHttpServer())
        .get('/v1/me/profile')
        .set('Authorization', `Bearer ${userJwt}`)
        .expect(200),
      request(app.getHttpServer())
        .get('/v1/profile/me')
        .set('Authorization', `Bearer ${userJwt}`)
        .expect(200),
      request(app.getHttpServer())
        .get('/v1/levels')
        .set('Authorization', `Bearer ${userJwt}`)
        .expect(200),
    ]);

    expect(streakRes.body.data.timezone).toBe('Asia/Kolkata');
    expect(streakRes.body.data.current_streak_days).toBe(1);
    expect(streakRes.body.data.longest_streak_days).toBe(1);
    expect(meProfileRes.body.data.streak.current_days).toBe(1);
    expect(profileMeRes.body.data.records.currentStreakDays).toBe(1);
    expect(profileMeRes.body.data.records.longestStreakDays).toBe(1);
    expect(levelsRes.body.data.current_streak_days).toBe(1);
    expect(levelsRes.body.data.longest_streak_days).toBe(1);

    // Rejecting that run via appeal.resolved(upheld) turns yesterday to missed across ALL endpoints
    await handler.handleEnvelope(
      'appeal.resolved',
      makeEnvelope('appeal.resolved', 'verification-service', {
        appeal_id: 'ap_tz_ist_1',
        activity_id: 'act_tz_ist_1',
        user_id: userId,
        outcome: 'upheld',
      }),
    );

    const [streakAfter, meProfileAfter, profileMeAfter, levelsAfter] = await Promise.all([
      request(app.getHttpServer())
        .get('/v1/streak')
        .set('Authorization', `Bearer ${userJwt}`)
        .expect(200),
      request(app.getHttpServer())
        .get('/v1/me/profile')
        .set('Authorization', `Bearer ${userJwt}`)
        .expect(200),
      request(app.getHttpServer())
        .get('/v1/profile/me')
        .set('Authorization', `Bearer ${userJwt}`)
        .expect(200),
      request(app.getHttpServer())
        .get('/v1/levels')
        .set('Authorization', `Bearer ${userJwt}`)
        .expect(200),
    ]);

    expect(streakAfter.body.data.current_streak_days).toBe(0);
    expect(streakAfter.body.data.longest_streak_days).toBe(0);
    expect(
      streakAfter.body.data.calendar.find((d: { date: string }) => d.date === istYesterday)?.status,
    ).toBe('missed');
    expect(meProfileAfter.body.data.streak.current_days).toBe(0);
    expect(profileMeAfter.body.data.records.currentStreakDays).toBe(0);
    expect(profileMeAfter.body.data.records.longestStreakDays).toBe(0);
    expect(levelsAfter.body.data.current_streak_days).toBe(0);
  });

  it('POST /v1/streak/freeze validates error codes, serializes concurrent requests when 1 freeze remains, and compensates wallet on DB failure', async () => {
    const userId = 'u_freeze_int';
    const userJwt = await signJwt(userId, 'user');
    const today = new Date().toISOString().slice(0, 10);
    const activeDay = addCalendarDays(today, -3);
    const missedDay1 = addCalendarDays(today, -2);
    const missedDay2 = addCalendarDays(today, -1);

    await prisma.streak.create({
      data: {
        user_id: userId,
        current_days: 1,
        longest_days: 1,
        last_active_date: activeDay,
        freezes_available: 1,
        timezone: 'UTC',
      },
    });
    await prisma.userActivityDay.create({
      data: { user_id: userId, day: activeDay },
    });

    // 1. Validation & error codes
    await request(app.getHttpServer())
      .post('/v1/streak/freeze')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ date: missedDay1 })
      .expect(422)
      .expect((r) => expect(r.body.error.code).toBe(ErrorCode.IDEMPOTENCY_KEY_REQUIRED));

    await request(app.getHttpServer())
      .post('/v1/streak/freeze')
      .set('Authorization', `Bearer ${userJwt}`)
      .set('Idempotency-Key', 'err-active')
      .send({ date: activeDay })
      .expect(422)
      .expect((r) => {
        expect(r.body.error.code).toBe(ErrorCode.DATE_NOT_FREEZABLE);
        expect(r.body.error.details.reason).toBe('not_missed');
      });

    await request(app.getHttpServer())
      .post('/v1/streak/freeze')
      .set('Authorization', `Bearer ${userJwt}`)
      .set('Idempotency-Key', 'err-old')
      .send({ date: addCalendarDays(today, -20) })
      .expect(422)
      .expect((r) => {
        expect(r.body.error.code).toBe(ErrorCode.DATE_NOT_FREEZABLE);
        expect(r.body.error.details.reason).toBe('outside_window');
      });

    // 2. Partial failure compensation: force Postgres trigger failure AFTER wallet use succeeds
    walletInventory.set(userId, 1);
    const releaseCountBefore = walletReleaseCalls.length;
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION fail_freeze_use_once() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'simulated db failure after wallet debit';
      END;
      $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER trg_fail_freeze_use_once
      BEFORE INSERT ON "streak_freeze_uses"
      FOR EACH ROW EXECUTE FUNCTION fail_freeze_use_once();
    `);

    try {
      await request(app.getHttpServer())
        .post('/v1/streak/freeze')
        .set('Authorization', `Bearer ${userJwt}`)
        .set('Idempotency-Key', 'freeze-rollback-key')
        .send({ date: missedDay1 })
        .expect(500);

      // Compensating release must have restored inventory back to 1 and left DB clean
      expect(walletReleaseCalls.length).toBe(releaseCountBefore + 1);
      expect(walletInventory.get(userId)).toBe(1);
      const rows = await prisma.streakFreezeDay.count({ where: { user_id: userId } });
      expect(rows).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS trg_fail_freeze_use_once ON "streak_freeze_uses"`,
      );
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS fail_freeze_use_once()`);
    }

    // 3. Concurrency: only 1 freeze available; send two parallel freeze calls for missedDay1 and missedDay2
    walletInventory.set(userId, 1);
    const [resA, resB] = await Promise.all([
      request(app.getHttpServer())
        .post('/v1/streak/freeze')
        .set('Authorization', `Bearer ${userJwt}`)
        .set('Idempotency-Key', 'concurrent-freeze-1')
        .send({ date: missedDay1 }),
      request(app.getHttpServer())
        .post('/v1/streak/freeze')
        .set('Authorization', `Bearer ${userJwt}`)
        .set('Idempotency-Key', 'concurrent-freeze-2')
        .send({ date: missedDay2 }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 422]);
    const winner = resA.status === 200 ? resA : resB;
    const loser = resA.status === 422 ? resA : resB;
    expect(winner.body.data.freezes_remaining).toBe(0);
    expect(loser.body.error.code).toBe(ErrorCode.NO_FREEZES_AVAILABLE);
    expect(walletInventory.get(userId)).toBe(0);

    // Repeating same protected date with a fresh key returns DATE_NOT_FREEZABLE (already_protected)
    const winnerDate = resA.status === 200 ? missedDay1 : missedDay2;
    await request(app.getHttpServer())
      .post('/v1/streak/freeze')
      .set('Authorization', `Bearer ${userJwt}`)
      .set('Idempotency-Key', 'err-already-protected')
      .send({ date: winnerDate })
      .expect(422)
      .expect((r) => {
        expect(r.body.error.code).toBe(ErrorCode.DATE_NOT_FREEZABLE);
        expect(r.body.error.details.reason).toBe('already_protected');
      });

    // 4. Replay of winning key consumes nothing
    const useCallsBeforeReplay = walletUseCalls.length;
    const winnerKey = resA.status === 200 ? 'concurrent-freeze-1' : 'concurrent-freeze-2';
    const replay = await request(app.getHttpServer())
      .post('/v1/streak/freeze')
      .set('Authorization', `Bearer ${userJwt}`)
      .set('Idempotency-Key', winnerKey)
      .send({ date: winnerDate })
      .expect(200);
    expect(replay.body.data).toEqual({
      ...winner.body.data,
      replayed: true,
    });
    expect(walletUseCalls.length).toBe(useCallsBeforeReplay);

    // Replay same key with different date -> IDEMPOTENCY_CONFLICT
    await request(app.getHttpServer())
      .post('/v1/streak/freeze')
      .set('Authorization', `Bearer ${userJwt}`)
      .set('Idempotency-Key', winnerKey)
      .send({ date: addCalendarDays(today, -4) })
      .expect(409)
      .expect((r) => expect(r.body.error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT));
  });
});
