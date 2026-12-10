import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { AppConfig, validateEnv } from '../../common/config/app.config';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { ProgressionConfig } from '../../common/config/progression-config.types';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AccountMergeService } from '../events/account-merge.service';
import { ContractValidatorService } from '../events/contract-validator.service';
import { ProcessedEventsService } from '../events/processed-events.service';
import {
  NonRetryableEventError,
  ProgressionEventsHandler,
  RetryableEventError,
} from '../events/progression-events.handler';
import { SubjectPurgeService } from '../events/subject-purge.service';
import { ProgressionService } from '../progression/progression.service';
import { AccessCacheService } from './access-cache.service';
import { LevelsService } from './levels.service';

function loadSampleConfig(): ProgressionConfig {
  const filePath = path.resolve(__dirname, '../../../config/progression-config.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProgressionConfig;
}

interface FakeDbState {
  processedEvents: Set<string>;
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
  premiumCache: Map<
    string,
    { user_id: string; premium: boolean; premium_until: Date | null; occurred_at: Date }
  >;
  levelsBlockCache: Map<
    string,
    { user_id: string; blocked: boolean; blocked_until: Date | null; occurred_at: Date }
  >;
  outbox: Array<{ id: string; topic: string; payload: unknown }>;
}

function createInMemoryDb() {
  const state: FakeDbState = {
    processedEvents: new Set(),
    userLevels: new Map(),
    levelRecords: [],
    premiumCache: new Map(),
    levelsBlockCache: new Map(),
    outbox: [],
  };

  function cloneState(): FakeDbState {
    return {
      processedEvents: new Set(state.processedEvents),
      userLevels: new Map(state.userLevels),
      levelRecords: state.levelRecords.map((r) => ({ ...r })),
      premiumCache: new Map([...state.premiumCache.entries()].map(([k, v]) => [k, { ...v }])),
      levelsBlockCache: new Map(
        [...state.levelsBlockCache.entries()].map(([k, v]) => [k, { ...v }]),
      ),
      outbox: state.outbox.map((o) => ({ ...o })),
    };
  }

  function restoreState(snapshot: FakeDbState): void {
    state.processedEvents = snapshot.processedEvents;
    state.userLevels = snapshot.userLevels;
    state.levelRecords = snapshot.levelRecords;
    state.premiumCache = snapshot.premiumCache;
    state.levelsBlockCache = snapshot.levelsBlockCache;
    state.outbox = snapshot.outbox;
  }

  const client = {
    processedEvent: {
      findUnique: async ({ where }: { where: { event_id: string } }) =>
        state.processedEvents.has(where.event_id) ? { event_id: where.event_id } : null,
    },
    userLevel: {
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
      create: async ({
        data,
      }: {
        data: {
          user_id: string;
          level_number: number;
          state: string;
          activity_id: string | null;
          config_version: number;
          at: Date;
        };
      }) => {
        const rec = { ...data, skip_id: null };
        state.levelRecords.push(rec);
        return rec;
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
      if (sql.includes('INSERT INTO "processed_events"')) {
        const eventId = String(values[0]);
        if (state.processedEvents.has(eventId)) return 0;
        state.processedEvents.add(eventId);
        return 1;
      }
      if (sql.includes('INSERT INTO "user_levels"')) {
        const userId = String(values[0]);
        if (!state.userLevels.has(userId)) {
          state.userLevels.set(userId, 1);
          return 1;
        }
        return 0;
      }
      if (sql.includes('INSERT INTO "premium_cache"')) {
        const [userId, premium, premiumUntil, occurredAt] = values as [
          string,
          boolean,
          Date | null,
          Date,
        ];
        const existing = state.premiumCache.get(userId);
        if (!existing || existing.occurred_at.getTime() <= occurredAt.getTime()) {
          state.premiumCache.set(userId, {
            user_id: userId,
            premium,
            premium_until: premiumUntil,
            occurred_at: occurredAt,
          });
          return 1;
        }
        return 0;
      }
      if (sql.includes('INSERT INTO "levels_block_cache"') && sql.includes('DO UPDATE')) {
        const [userId, blocked, blockedUntil, occurredAt] = values as [
          string,
          boolean,
          Date | null,
          Date,
        ];
        const existing = state.levelsBlockCache.get(userId);
        if (!existing || existing.occurred_at.getTime() <= occurredAt.getTime()) {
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
      throw new Error(`Unexpected raw SQL: ${sql}`);
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join(' ');
      if (sql.includes('FROM "user_levels"')) {
        const userId = String(values[0]);
        return [{ user_id: userId, current_level: state.userLevels.get(userId) ?? 1 }];
      }
      throw new Error(`Unexpected queryRaw: ${sql}`);
    },
  };

  const txHelper = {
    runInTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const snap = cloneState();
      try {
        return await fn(client);
      } catch (err) {
        restoreState(snap);
        throw err;
      }
    },
  };

  return { state, client, txHelper };
}

function makeEnvelope(
  type: string,
  producer: string,
  payload: unknown,
  opts: {
    event_id?: string;
    occurred_at?: string;
  } = {},
) {
  return {
    event_id: opts.event_id ?? `ev_${Math.random().toString(36).slice(2)}`,
    type,
    version: 1,
    occurred_at: opts.occurred_at ?? '2026-12-09T10:00:00Z',
    producer,
    trace_id: 'tr_test',
    payload,
  };
}

describe('Step 1 ProgressionEventsHandler & AccessCacheService', () => {
  let configServer: http.Server;
  let verificationServer: http.Server;
  let configVersion = 1;
  let verificationMode: 'allow' | 'block' | 'fail' = 'allow';
  let verificationCalls = 0;

  let configUrl = '';
  let verificationUrl = '';

  beforeAll(async () => {
    const baseCfg = loadSampleConfig();
    configServer = http.createServer((req, res) => {
      if (req.url === '/internal/config/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ...baseCfg, version: configVersion }, error: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    verificationServer = http.createServer((req, res) => {
      verificationCalls += 1;
      if (verificationMode === 'fail') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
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
            blocked_until: blocked ? '2027-01-01T00:00:00Z' : null,
          },
          error: null,
        }),
      );
    });

    await new Promise<void>((r) => configServer.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => verificationServer.listen(0, '127.0.0.1', r));
    configUrl = `http://127.0.0.1:${(configServer.address() as { port: number }).port}`;
    verificationUrl = `http://127.0.0.1:${(verificationServer.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => configServer.close(() => r()));
    await new Promise<void>((r) => verificationServer.close(() => r()));
  });

  async function buildHarness() {
    configVersion = 1;
    verificationMode = 'allow';
    verificationCalls = 0;

    const env = validateEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
      IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
      INTERNAL_API_TOKEN: 'test-token-123',
      CONFIG_SERVICE_URL: configUrl,
      VERIFICATION_SERVICE_URL: verificationUrl,
      WALLET_SERVICE_URL: 'http://localhost:3004',
    });
    const appConfig = new AppConfig(new ConfigService(env));
    const configCache = new ConfigCacheService(appConfig);
    await configCache.onModuleInit();

    const db = createInMemoryDb();
    const contracts = new ContractValidatorService();
    const processedEvents = new ProcessedEventsService(
      db.client as unknown as PrismaService,
      db.txHelper as unknown as TransactionHelper,
    );
    const accessCache = new AccessCacheService(db.client as unknown as PrismaService, appConfig);
    const levelsService = new LevelsService(
      db.client as unknown as PrismaService,
      configCache,
      accessCache,
      contracts,
    );
    const progressionStub = {
      processActivityProgressionInTx: async () => undefined,
      processRaceFinishedInTx: async () => undefined,
      addStreakFreezeInTx: async () => undefined,
    } as unknown as ProgressionService;
    const handler = new ProgressionEventsHandler(
      appConfig,
      contracts,
      processedEvents,
      levelsService,
      accessCache,
      configCache,
      progressionStub,
      new AccountMergeService(contracts),
      new SubjectPurgeService(db.txHelper as unknown as TransactionHelper),
    );
    return { db, configCache, handler };
  }

  it('clears level on qualifying run, ignores duplicates, and records config_version', async () => {
    const { db, handler } = await buildHarness();

    const ev = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'act_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T09:00:00Z',
        distance_m: 1200,
        duration_s: 500,
        avg_pace_s_per_km: 416,
        best_km_s: 400,
        splits: [400],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      { event_id: 'ev_dup_1' },
    );

    await handler.handleEnvelope('activity.verified', ev);
    await handler.handleEnvelope('activity.verified', ev); // duplicate event_id

    expect(verificationCalls).toBe(1); // first call hit verification, cached thereafter
    expect(db.state.userLevels.get('u_1')).toBe(2);
    expect(db.state.levelRecords).toHaveLength(1);
    expect(db.state.levelRecords[0]).toMatchObject({
      user_id: 'u_1',
      level_number: 1,
      state: 'cleared',
      activity_id: 'act_1',
      config_version: 1,
    });
    expect(db.state.outbox).toHaveLength(1);
    expect(db.state.outbox[0].topic).toBe('level.cleared');

    // Different event_id with same activity_id does not clear level 2
    await handler.handleEnvelope(
      'activity.verified',
      makeEnvelope(
        'activity.verified',
        'verification-service',
        { ...(ev.payload as object), distance_m: 5000, duration_s: 900 },
        { event_id: 'ev_dup_act' },
      ),
    );
    expect(db.state.userLevels.get('u_1')).toBe(2);
    expect(db.state.outbox).toHaveLength(1);
  });

  it('ignores guests completely', async () => {
    const { db, handler } = await buildHarness();
    await handler.handleEnvelope(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'act_g1',
        owner_id: 'g_1',
        owner_type: 'guest',
        type: 'run',
        started_at: '2026-12-09T09:00:00Z',
        distance_m: 5000,
        duration_s: 900,
        avg_pace_s_per_km: 300,
        best_km_s: 290,
        splits: [290],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );

    expect(db.state.userLevels.size).toBe(0);
    expect(db.state.levelRecords).toHaveLength(0);
    expect(db.state.outbox).toHaveLength(0);
    expect(verificationCalls).toBe(0);
  });

  it('blocks progress when user is blocked and retries when verification fails on cache miss', async () => {
    const { db, handler } = await buildHarness();

    // Cache miss + verification 500 -> throws RetryableEventError and rolls back processed_events
    verificationMode = 'fail';
    const actEv = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'act_fail',
        owner_id: 'u_2',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T09:00:00Z',
        distance_m: 2000,
        duration_s: 500,
        avg_pace_s_per_km: 250,
        best_km_s: 245,
        splits: [245],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      { event_id: 'ev_retry_1' },
    );
    await expect(handler.handleEnvelope('activity.verified', actEv)).rejects.toThrow(
      RetryableEventError,
    );
    expect(db.state.processedEvents.has('ev_retry_1')).toBe(false);
    expect(db.state.userLevels.has('u_2')).toBe(false);

    // Block user via event, then retry activity -> no progress!
    await handler.handleEnvelope(
      'user.levels_blocked.changed',
      makeEnvelope(
        'user.levels_blocked.changed',
        'verification-service',
        { user_id: 'u_2', blocked: true, blocked_until: '2027-01-01T00:00:00Z' },
        { occurred_at: '2026-12-09T10:05:00Z' },
      ),
    );
    await handler.handleEnvelope('activity.verified', actEv);
    expect(db.state.userLevels.get('u_2')).toBe(1);
    expect(db.state.levelRecords).toHaveLength(0);
    expect(db.state.outbox).toHaveLength(0);
  });

  it('preserves newer state when premium.changed or user.levels_blocked.changed arrive out of order', async () => {
    const { db, handler } = await buildHarness();

    // Newer block event (T2) arrives BEFORE older unblock event (T1)
    await handler.handleEnvelope(
      'user.levels_blocked.changed',
      makeEnvelope(
        'user.levels_blocked.changed',
        'verification-service',
        { user_id: 'u_3', blocked: true, blocked_until: null },
        { event_id: 'ev_b2', occurred_at: '2026-12-09T12:00:00Z' },
      ),
    );
    await handler.handleEnvelope(
      'user.levels_blocked.changed',
      makeEnvelope(
        'user.levels_blocked.changed',
        'verification-service',
        { user_id: 'u_3', blocked: false, blocked_until: null },
        { event_id: 'ev_b1', occurred_at: '2026-12-09T11:00:00Z' },
      ),
    );
    expect(db.state.levelsBlockCache.get('u_3')?.blocked).toBe(true);

    // Newer premium=false (T2) arrives BEFORE older premium=true (T1)
    await handler.handleEnvelope(
      'premium.changed',
      makeEnvelope(
        'premium.changed',
        'subscription-service',
        { user_id: 'u_3', premium: false, premium_until: null },
        { event_id: 'ev_p2', occurred_at: '2026-12-09T12:00:00Z' },
      ),
    );
    await handler.handleEnvelope(
      'premium.changed',
      makeEnvelope(
        'premium.changed',
        'subscription-service',
        { user_id: 'u_3', premium: true, premium_until: null },
        { event_id: 'ev_p1', occurred_at: '2026-12-09T11:00:00Z' },
      ),
    );
    expect(db.state.premiumCache.get('u_3')?.premium).toBe(false);
  });

  it('handles duplicate and reordered activity.verified deliveries and clears only the current level', async () => {
    const { db, handler } = await buildHarness();

    // Run 2 (2500m, 500s - qualifies for L1 and L2) arrives BEFORE Run 1 (1000m, 600s - qualifies only for L1)
    const run2 = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'act_run2',
        owner_id: 'u_reorder',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T10:00:00Z',
        distance_m: 2500,
        duration_s: 500,
        avg_pace_s_per_km: 200,
        best_km_s: 195,
        splits: [195, 200],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      { event_id: 'ev_run2' },
    );

    const run1 = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'act_run1',
        owner_id: 'u_reorder',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T09:00:00Z',
        distance_m: 1000,
        duration_s: 600,
        avg_pace_s_per_km: 600,
        best_km_s: 600,
        splits: [600],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      { event_id: 'ev_run1' },
    );

    // Run 2 clears only current level (L1 -> 2), even though distance/time meet L2 too
    await handler.handleEnvelope('activity.verified', run2);
    // Duplicate delivery of Run 2 is ignored
    await handler.handleEnvelope('activity.verified', run2);
    expect(db.state.userLevels.get('u_reorder')).toBe(2);
    expect(db.state.levelRecords).toHaveLength(1);
    expect(db.state.levelRecords[0].level_number).toBe(1);

    // Late Run 1 (1000m) does NOT clear L2 (needs 2000m)
    await handler.handleEnvelope('activity.verified', run1);
    expect(db.state.userLevels.get('u_reorder')).toBe(2);
    expect(db.state.levelRecords).toHaveLength(1);
  });

  it('requires premium_cache true to clear a premium-only level', async () => {
    const { db, handler } = await buildHarness();
    db.state.userLevels.set('u_prem', 4); // Level 4 is premium_only in sample config

    const runL4 = (activityId: string, eventId: string) =>
      makeEnvelope(
        'activity.verified',
        'verification-service',
        {
          activity_id: activityId,
          owner_id: 'u_prem',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-09T09:00:00Z',
          distance_m: 5000,
          duration_s: 2400,
          avg_pace_s_per_km: 480,
          best_km_s: 470,
          splits: [470, 480, 480, 485, 485],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
        { event_id: eventId },
      );

    // Without premium_cache true, level 4 is not cleared
    await handler.handleEnvelope('activity.verified', runL4('act_p1', 'ev_p_no'));
    expect(db.state.userLevels.get('u_prem')).toBe(4);
    expect(db.state.levelRecords).toHaveLength(0);

    // Grant premium via premium.changed, then level 4 clears
    await handler.handleEnvelope(
      'premium.changed',
      makeEnvelope(
        'premium.changed',
        'subscription-service',
        { user_id: 'u_prem', premium: true, premium_until: null },
        { event_id: 'ev_prem_on', occurred_at: '2026-12-09T09:30:00Z' },
      ),
    );
    await handler.handleEnvelope('activity.verified', runL4('act_p2', 'ev_p_yes'));
    expect(db.state.userLevels.get('u_prem')).toBe(5);
    expect(db.state.levelRecords).toHaveLength(1);
    expect(db.state.levelRecords[0].level_number).toBe(4);
  });

  it('refreshes config on config.published and rejects malformed event envelopes', async () => {
    const { db, handler } = await buildHarness();

    configVersion = 3;
    await handler.handleEnvelope(
      'config.published',
      makeEnvelope('config.published', 'config-service', {
        version: 3,
        effective_at: '2026-12-09T10:00:00Z',
      }),
    );

    await handler.handleEnvelope(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'act_v3',
        owner_id: 'u_4',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T10:01:00Z',
        distance_m: 1500,
        duration_s: 450,
        avg_pace_s_per_km: 300,
        best_km_s: 290,
        splits: [290],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );

    expect(db.state.levelRecords[0].config_version).toBe(3);

    await expect(handler.handleRaw('activity.verified', '{bad json')).rejects.toThrow(
      NonRetryableEventError,
    );
  });
});
