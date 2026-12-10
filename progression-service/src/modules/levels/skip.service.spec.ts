import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { Skip } from '@prisma/client';
import { AppConfig, validateEnv } from '../../common/config/app.config';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { ProgressionConfig } from '../../common/config/progression-config.types';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from '../events/contract-validator.service';
import { SkipRecoveryJob } from '../jobs/skip-recovery.job';
import { AccessCacheService } from './access-cache.service';
import { LevelsService } from './levels.service';
import { SkipService } from './skip.service';
import { WalletClient } from './wallet.client';

function loadSampleConfig(): ProgressionConfig {
  const filePath = path.resolve(__dirname, '../../../config/progression-config.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProgressionConfig;
}

interface FakeSkipDb {
  userLevels: Map<string, number>;
  levelRecords: Array<{
    user_id: string;
    level_number: number;
    state: string;
    activity_id: string | null;
    skip_id: string | null;
    config_version: number;
    at: Date;
  }>;
  skips: Map<string, Skip>;
  premiumCache: Map<
    string,
    { user_id: string; premium: boolean; premium_until: Date | null; occurred_at: Date }
  >;
  levelsBlockCache: Map<
    string,
    { user_id: string; blocked: boolean; blocked_until: Date | null; occurred_at: Date }
  >;
  userBadges: Array<{ user_id: string; badge_id: string }>;
  outbox: Array<{ id: string; topic: string; payload: unknown }>;
}

function createInMemorySkipDb() {
  const state: FakeSkipDb = {
    userLevels: new Map(),
    levelRecords: [],
    skips: new Map(),
    premiumCache: new Map(),
    levelsBlockCache: new Map(),
    userBadges: [],
    outbox: [],
  };
  let failNextSkipFinalization = false;
  let userLock: Promise<void> = Promise.resolve();

  function clone(): FakeSkipDb {
    return {
      userLevels: new Map(state.userLevels),
      levelRecords: state.levelRecords.map((r) => ({ ...r })),
      skips: new Map([...state.skips.entries()].map(([k, v]) => [k, { ...v }])),
      premiumCache: new Map([...state.premiumCache.entries()].map(([k, v]) => [k, { ...v }])),
      levelsBlockCache: new Map(
        [...state.levelsBlockCache.entries()].map(([k, v]) => [k, { ...v }]),
      ),
      userBadges: state.userBadges.map((b) => ({ ...b })),
      outbox: state.outbox.map((o) => ({ ...o })),
    };
  }

  function restore(snap: FakeSkipDb): void {
    state.userLevels = snap.userLevels;
    state.levelRecords = snap.levelRecords;
    state.skips = snap.skips;
    state.premiumCache = snap.premiumCache;
    state.levelsBlockCache = snap.levelsBlockCache;
    state.userBadges = snap.userBadges;
    state.outbox = snap.outbox;
  }

  const client = {
    userLevel: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.userLevels.has(where.user_id)
          ? { user_id: where.user_id, current_level: state.userLevels.get(where.user_id)! }
          : null,
      update: async ({
        where,
        data,
      }: {
        where: { user_id: string };
        data: { current_level: number };
      }) => {
        state.userLevels.set(where.user_id, data.current_level);
        return { user_id: where.user_id, current_level: data.current_level };
      },
    },
    levelRecord: {
      findFirst: async ({ where }: { where: { activity_id: string } }) =>
        state.levelRecords.find((r) => r.activity_id === where.activity_id) ?? null,
      findUnique: async ({
        where,
      }: {
        where: { user_id_level_number: { user_id: string; level_number: number } };
      }) =>
        state.levelRecords.find(
          (r) =>
            r.user_id === where.user_id_level_number.user_id &&
            r.level_number === where.user_id_level_number.level_number,
        ) ?? null,
      findMany: async ({
        where,
      }: {
        where: { user_id: string; level_number?: { in: number[] } };
      }) =>
        state.levelRecords.filter(
          (r) =>
            r.user_id === where.user_id &&
            (!where.level_number || where.level_number.in.includes(r.level_number)),
        ),
      create: async ({
        data,
      }: {
        data: {
          user_id: string;
          level_number: number;
          state: string;
          activity_id: string | null;
          skip_id?: string | null;
          config_version: number;
          at: Date;
        };
      }) => {
        if (
          state.levelRecords.some(
            (r) => r.user_id === data.user_id && r.level_number === data.level_number,
          )
        ) {
          throw { code: 'P2002', message: 'Duplicate level_record' };
        }
        const rec = { ...data, skip_id: data.skip_id ?? null };
        state.levelRecords.push(rec);
        return rec;
      },
    },
    skip: {
      findUnique: async ({ where }: { where: { id?: string; idempotency_key?: string } }) => {
        if (where.id) return state.skips.get(where.id) ?? null;
        if (where.idempotency_key) {
          for (const s of state.skips.values()) {
            if (s.idempotency_key === where.idempotency_key) return s;
          }
        }
        return null;
      },
      findMany: async ({
        where,
        take,
      }: {
        where: { state: { in: string[] }; updated_at: { lt: Date } };
        take?: number;
      }) => {
        const list = [...state.skips.values()].filter(
          (s) =>
            where.state.in.includes(s.state) &&
            s.updated_at.getTime() < where.updated_at.lt.getTime(),
        );
        return take ? list.slice(0, take) : list;
      },
      create: async ({
        data,
      }: {
        data: {
          id: string;
          user_id: string;
          from_level: number;
          to_level: number;
          cost: number;
          state: string;
          idempotency_key: string;
          config_version: number;
        };
      }) => {
        for (const s of state.skips.values()) {
          if (s.idempotency_key === data.idempotency_key) {
            throw { code: 'P2002', message: 'Unique idempotency_key violation' };
          }
        }
        const now = new Date();
        const row: Skip = {
          id: data.id,
          user_id: data.user_id,
          from_level: data.from_level,
          to_level: data.to_level,
          cost: data.cost,
          state: data.state,
          idempotency_key: data.idempotency_key,
          config_version: data.config_version,
          wallet_ledger_id: null,
          error_code: null,
          created_at: now,
          updated_at: now,
        };
        state.skips.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Skip> }) => {
        if (data.state === 'done' && failNextSkipFinalization) {
          failNextSkipFinalization = false;
          throw new Error('Simulated DB finalization failure');
        }
        const existing = state.skips.get(where.id);
        if (!existing) throw new Error(`Skip not found: ${where.id}`);
        const updated: Skip = { ...existing, ...data };
        state.skips.set(where.id, updated);
        return updated;
      },
    },
    premiumCache: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.premiumCache.get(where.user_id) ?? null,
    },
    levelsBlockCache: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.levelsBlockCache.get(where.user_id) ?? null,
    },
    outbox: {
      create: async ({ data }: { data: { id: string; topic: string; payload: unknown } }) => {
        state.outbox.push(data);
        return data;
      },
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join(' ');
      if (sql.includes('INSERT INTO "user_levels"')) {
        const userId = String(values[0]);
        if (!state.userLevels.has(userId)) {
          state.userLevels.set(userId, 1);
          return 1;
        }
        return 0;
      }
      if (sql.includes('INSERT INTO "levels_block_cache"') && sql.includes('DO NOTHING')) {
        const [userId, blocked, blockedUntil, occurredAt] = values as [
          string,
          boolean,
          Date | null,
          Date,
        ];
        if (!state.levelsBlockCache.has(userId)) {
          state.levelsBlockCache.set(userId, {
            user_id: userId,
            blocked,
            blocked_until: blockedUntil,
            occurred_at: occurredAt,
          });
          return 1;
        }
        return 0;
      }
      throw new Error(`Unexpected executeRaw: ${sql}`);
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join(' ');
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return [{ acquired: true }];
      }
      if (sql.includes('FROM "user_levels"')) {
        const userId = String(values[0]);
        return [{ user_id: userId, current_level: state.userLevels.get(userId) ?? 1 }];
      }
      throw new Error(`Unexpected queryRaw: ${sql}`);
    },
  };

  const txContext = new AsyncLocalStorage<boolean>();
  const txHelper = {
    runInTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      if (txContext.getStore()) {
        const snap = clone();
        try {
          return await fn(client);
        } catch (err) {
          restore(snap);
          throw err;
        }
      }
      const prev = userLock;
      let release!: () => void;
      userLock = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      const snap = clone();
      try {
        return await txContext.run(true, () => fn(client));
      } catch (err) {
        restore(snap);
        throw err;
      } finally {
        release();
      }
    },
  };

  return {
    state,
    client,
    txHelper,
    setFailNextFinalization: (v: boolean) => {
      failNextSkipFinalization = v;
    },
  };
}

describe('Step 2 SkipService, LevelsService & SkipRecoveryJob', () => {
  let walletServer: http.Server;
  let verificationServer: http.Server;
  let configServer: http.Server;

  let walletDebitCalls = 0;
  let walletRefundCalls = 0;
  let lastRefundBody: Record<string, unknown> | null = null;
  let walletDebitMode: 'ok' | 'insufficient' | 'timeout' | 'delay_ok' = 'ok';
  let onWalletDebitHook: (() => Promise<void>) | null = null;
  let verificationMode: 'allow' | 'block' | 'fail' = 'allow';
  const walletIdempSeen = new Map<string, { ledger_id: string; balance: number }>();

  let walletUrl = '';
  let verificationUrl = '';
  let configUrl = '';

  beforeAll(async () => {
    const sampleCfg = loadSampleConfig();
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
            if (walletDebitMode === 'timeout') {
              await new Promise((r) => setTimeout(r, 400));
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({ data: { ledger_id: 'l_late', balance: 0, replayed: false } }),
              );
              return;
            }
            if (walletDebitMode === 'delay_ok') {
              await new Promise((r) => setTimeout(r, 80));
            }
            if (walletDebitMode === 'insufficient') {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  data: null,
                  error: { code: 'INSUFFICIENT_COINS', message: 'Not enough coins' },
                }),
              );
              return;
            }
            const key = String(req.headers['idempotency-key'] ?? body.idempotency_key ?? '');
            const existing = walletIdempSeen.get(key);
            if (existing) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ data: { ...existing, replayed: true }, error: null }));
              return;
            }
            const created = { ledger_id: `l_${walletDebitCalls}`, balance: 500 };
            walletIdempSeen.set(key, created);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: { ...created, replayed: false }, error: null }));
            return;
          }

          if (req.url === '/internal/refund') {
            walletRefundCalls += 1;
            lastRefundBody = body;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                data: { ledger_id: `lr_${walletRefundCalls}`, balance: 610, replayed: false },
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
      new Promise<void>((r) => configServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => verificationServer.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => walletServer.listen(0, '127.0.0.1', r)),
    ]);

    configUrl = `http://127.0.0.1:${(configServer.address() as { port: number }).port}`;
    verificationUrl = `http://127.0.0.1:${(verificationServer.address() as { port: number }).port}`;
    walletUrl = `http://127.0.0.1:${(walletServer.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    configServer.closeAllConnections();
    verificationServer.closeAllConnections();
    walletServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => configServer.close(() => r())),
      new Promise<void>((r) => verificationServer.close(() => r())),
      new Promise<void>((r) => walletServer.close(() => r())),
    ]);
  });

  async function buildHarness(timeoutMs = 5000) {
    walletDebitCalls = 0;
    walletRefundCalls = 0;
    lastRefundBody = null;
    walletDebitMode = 'ok';
    onWalletDebitHook = null;
    verificationMode = 'allow';
    walletIdempSeen.clear();

    const env = validateEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
      IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
      INTERNAL_API_TOKEN: 'test-token-123',
      CONFIG_SERVICE_URL: configUrl,
      VERIFICATION_URL: verificationUrl,
      WALLET_URL: walletUrl,
      HTTP_CLIENT_TIMEOUT_MS: String(timeoutMs),
      SKIP_RECOVERY_AGE_MS: '120000',
    });
    const appConfig = new AppConfig(new ConfigService(env));
    const configCache = new ConfigCacheService(appConfig);
    await configCache.onModuleInit();

    const db = createInMemorySkipDb();
    const contracts = new ContractValidatorService();
    const accessCache = new AccessCacheService(db.client as unknown as PrismaService, appConfig);
    const levelsService = new LevelsService(
      db.client as unknown as PrismaService,
      configCache,
      accessCache,
      contracts,
    );
    const walletClient = new WalletClient(appConfig);
    const skipService = new SkipService(
      db.client as unknown as PrismaService,
      db.txHelper as unknown as TransactionHelper,
      appConfig,
      configCache,
      accessCache,
      walletClient,
      contracts,
    );
    const recoveryJob = new SkipRecoveryJob(
      db.txHelper as unknown as TransactionHelper,
      skipService,
    );

    return { db, levelsService, skipService, recoveryJob };
  }

  it('executes saga success, writes skipped records without coins or badges, and replays identical key', async () => {
    const { db, skipService } = await buildHarness();

    const res = await skipService.skipLevels({
      userId: 'u_1',
      fromLevel: 1,
      levels: 2,
      idempotencyKey: 'skip-key-1',
      traceId: 'tr_1',
    });

    expect(res).toEqual({
      skip_id: expect.stringMatching(/^sk_/),
      from_level: 1,
      to_level: 3,
      levels: [1, 2],
      cost: 110, // 40 + 70
      state: 'done',
      current_level: 3,
      config_version: 1,
      replayed: false,
    });
    expect(walletDebitCalls).toBe(1);
    expect(db.state.userLevels.get('u_1')).toBe(3);
    expect(db.state.levelRecords).toHaveLength(2);
    expect(
      db.state.levelRecords.every((r) => r.state === 'skipped' && r.activity_id === null),
    ).toBe(true);
    // Skipping never grants coins (no level.cleared) or badges
    expect(db.state.outbox).toHaveLength(1);
    expect(db.state.outbox[0].topic).toBe('level.skipped');
    expect(db.state.userBadges).toHaveLength(0);

    // Repeated request with same key returns first result with zero additional debits
    const replay = await skipService.skipLevels({
      userId: 'u_1',
      fromLevel: 1,
      levels: 2,
      idempotencyKey: 'skip-key-1',
    });
    expect(replay).toEqual({ ...res, replayed: true });
    expect(walletDebitCalls).toBe(1);

    // Same key with different payload throws IDEMPOTENCY_CONFLICT
    await expect(
      skipService.skipLevels({
        userId: 'u_1',
        fromLevel: 1,
        levels: 1,
        idempotencyKey: 'skip-key-1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });
  });

  it('handles insufficient coins (402), debit-ok-then-DB-failure-then-refund, and verification 503', async () => {
    const { db, levelsService, skipService } = await buildHarness();

    // Insufficient coins -> skip marked failed, returns 402
    walletDebitMode = 'insufficient';
    await expect(
      skipService.skipLevels({
        userId: 'u_insuff',
        fromLevel: 1,
        levels: 1,
        idempotencyKey: 'key-insuff',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.INSUFFICIENT_COINS });
    const failedSkip = [...db.state.skips.values()].find((s) => s.idempotency_key === 'key-insuff');
    expect(failedSkip?.state).toBe('failed');

    // Debit ok then DB finalization failure -> refund called and skip marked refunded
    walletDebitMode = 'ok';
    db.setFailNextFinalization(true);
    await expect(
      skipService.skipLevels({
        userId: 'u_dbfail',
        fromLevel: 1,
        levels: 1,
        idempotencyKey: 'key-dbfail',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.SERVICE_UNAVAILABLE });
    expect(walletDebitCalls).toBe(2);
    expect(walletRefundCalls).toBe(1);
    const refundedSkip = [...db.state.skips.values()].find(
      (s) => s.idempotency_key === 'key-dbfail',
    )!;
    expect(refundedSkip.state).toBe('refunded');
    expect(lastRefundBody).toMatchObject({
      owner_id: 'u_dbfail',
      ref_id: refundedSkip.id,
      idempotency_key: `refund-${refundedSkip.id}`,
    });
    expect(db.state.userLevels.get('u_dbfail')).toBe(1);

    // Verification unavailable on cache miss -> 503 on GET /v1/levels and POST /v1/levels/skip
    verificationMode = 'fail';
    await expect(levelsService.getLevelsView('u_miss')).rejects.toMatchObject({
      code: ErrorCode.SERVICE_UNAVAILABLE,
    });
    await expect(
      skipService.skipLevels({
        userId: 'u_miss',
        fromLevel: 1,
        levels: 1,
        idempotencyKey: 'key-vfail',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.SERVICE_UNAVAILABLE });
  });

  it('produces exactly one wallet debit across 20 concurrent identical skip requests', async () => {
    const { db, skipService } = await buildHarness();
    walletDebitMode = 'delay_ok';

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        skipService.skipLevels({
          userId: 'u_conc',
          fromLevel: 1,
          levels: 2,
          idempotencyKey: 'concurrent-key-20',
        }),
      ),
    );

    expect(walletDebitCalls).toBe(1);
    const skipIds = new Set(results.map((r) => r.skip_id));
    expect(skipIds.size).toBe(1);
    expect(db.state.userLevels.get('u_conc')).toBe(3);
  });

  it('resolves wallet timeout via recovery job for stuck pending and stuck debited skips', async () => {
    const { db, skipService, recoveryJob } = await buildHarness(150);

    // 1. Wallet times out -> skip stays pending, caller gets 503
    walletDebitMode = 'timeout';
    await expect(
      skipService.skipLevels({
        userId: 'u_timeout',
        fromLevel: 1,
        levels: 1,
        idempotencyKey: 'key-timeout',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.SERVICE_UNAVAILABLE });

    const pendingSkip = [...db.state.skips.values()].find(
      (s) => s.idempotency_key === 'key-timeout',
    )!;
    expect(pendingSkip.state).toBe('pending');
    // Age > 2 minutes
    pendingSkip.updated_at = new Date(Date.now() - 180_000);

    // Wallet recovers; recovery job retries debit (idempotent) and finishes skip
    walletDebitMode = 'ok';
    const res1 = await recoveryJob.runSkipRecoveryJob(new Date());
    expect(res1).toMatchObject({ skipped: false, checked: 1, completed: 1 });
    expect(db.state.skips.get(pendingSkip.id)?.state).toBe('done');
    expect(db.state.userLevels.get('u_timeout')).toBe(2);

    // 2. Stuck pending with insufficient coins -> marked failed
    walletDebitMode = 'insufficient';
    db.state.skips.set('sk_stuck_fail', {
      id: 'sk_stuck_fail',
      user_id: 'u_sf',
      from_level: 1,
      to_level: 2,
      cost: 40,
      state: 'pending',
      idempotency_key: 'key-sf',
      config_version: 1,
      wallet_ledger_id: null,
      error_code: null,
      created_at: new Date(Date.now() - 200_000),
      updated_at: new Date(Date.now() - 200_000),
    });
    const res2 = await recoveryJob.runSkipRecoveryJob(new Date());
    expect(res2).toMatchObject({ checked: 1, failed: 1 });
    expect(db.state.skips.get('sk_stuck_fail')?.state).toBe('failed');

    // 3. Stuck debited where current_level already advanced -> cannot finalize -> refunded
    walletDebitMode = 'ok';
    db.state.userLevels.set('u_sd', 3);
    db.state.skips.set('sk_stuck_deb', {
      id: 'sk_stuck_deb',
      user_id: 'u_sd',
      from_level: 1,
      to_level: 2,
      cost: 40,
      state: 'debited',
      idempotency_key: 'key-sd',
      config_version: 1,
      wallet_ledger_id: 'l_sd',
      error_code: null,
      created_at: new Date(Date.now() - 200_000),
      updated_at: new Date(Date.now() - 200_000),
    });
    const res3 = await recoveryJob.runSkipRecoveryJob(new Date());
    expect(res3).toMatchObject({ checked: 1, refunded: 1 });
    expect(db.state.skips.get('sk_stuck_deb')?.state).toBe('refunded');
    expect(walletRefundCalls).toBe(1);
    expect(db.state.userLevels.get('u_sd')).toBe(3);
  });

  it('prevents level clear and skip racing on the same user from corrupting current_level', async () => {
    const { db, levelsService, skipService } = await buildHarness();

    // While wallet debit is in flight for skipping L1->L3, an activity.verified clears L1->L2
    onWalletDebitHook = async () => {
      await db.txHelper.runInTransaction(async (tx) => {
        await levelsService.handleActivityVerifiedInTx(tx as never, {
          activity_id: 'act_race_1',
          owner_id: 'u_race',
          owner_type: 'user',
          type: 'run',
          distance_m: 1500,
          duration_s: 450,
          trace_id: 'tr_race',
        });
      });
    };

    await expect(
      skipService.skipLevels({
        userId: 'u_race',
        fromLevel: 1,
        levels: 2,
        idempotencyKey: 'race-key-1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.LEVEL_MISMATCH });

    // Clear won cleanly: current_level is 2, L1 is 'cleared', skip was refunded
    expect(db.state.userLevels.get('u_race')).toBe(2);
    expect(db.state.levelRecords).toHaveLength(1);
    expect(db.state.levelRecords[0]).toMatchObject({
      level_number: 1,
      state: 'cleared',
      activity_id: 'act_race_1',
    });
    expect(walletRefundCalls).toBe(1);
    const raceSkip = [...db.state.skips.values()].find((s) => s.idempotency_key === 'race-key-1');
    expect(raceSkip?.state).toBe('refunded');
  });
});
