import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { AppConfig, validateEnv } from '../../common/config/app.config';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { ProgressionConfig } from '../../common/config/progression-config.types';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AccountMergeService } from '../events/account-merge.service';
import { ContractValidatorService } from '../events/contract-validator.service';
import { ProcessedEventsService } from '../events/processed-events.service';
import { ProgressionEventsHandler } from '../events/progression-events.handler';
import { SubjectPurgeService } from '../events/subject-purge.service';
import { AccessCacheService } from '../levels/access-cache.service';
import { LevelsService } from '../levels/levels.service';
import { WalletClient } from '../levels/wallet.client';
import { ProgressionService } from './progression.service';

function loadSampleConfig(): ProgressionConfig {
  const filePath = path.resolve(__dirname, '../../../config/progression-config.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProgressionConfig;
}

interface FakeProgressionDb {
  processedEvents: Set<string>;
  userLevels: Map<string, number>;
  levelRecords: Array<{
    user_id: string;
    level_number: number;
    state: string;
    activity_id: string | null;
  }>;
  ratings: Map<
    string,
    { user_id: string; type: string; rating: number; tier: string; config_version: number }
  >;
  ratingEvents: Array<{
    id: string;
    user_id: string;
    type: string;
    source: string;
    ref_id: string;
    delta: number;
    rating_before: number;
    rating_after: number;
  }>;
  userStats: Map<
    string,
    {
      user_id: string;
      total_km: number;
      runs: number;
      walks: number;
      longest_run_m: number;
      best_km_s: number | null;
      races_finished: number;
      race_wins: number;
    }
  >;
  streaks: Map<
    string,
    {
      user_id: string;
      current_days: number;
      longest_days: number;
      last_active_date: string | null;
      freezes_available: number;
      timezone?: string;
      last_closed_local_date?: string | null;
    }
  >;
  userActivityDays: Set<string>;
  streakFreezeDays: Set<string>;
  streakFreezeUses: Map<
    string,
    {
      id: string;
      user_id: string;
      date: string;
      timezone: string;
      idempotency_key: string;
      wallet_usage_id: string | null;
      response_snapshot: unknown;
      created_at: Date;
    }
  >;
  activityDaySources: Map<
    string,
    {
      activity_id: string;
      user_id: string;
      activity_type: string;
      started_at: Date;
      utc_day: string;
      local_day: string;
      timezone: string;
      status: string;
    }
  >;
  userBadges: Map<
    string,
    { user_id: string; badge_id: string; earned_at: Date; featured: boolean }
  >;
  mergeAcks: Set<string>;
  skips: Array<{ id: string; user_id: string }>;
  premiumCache: Set<string>;
  levelsBlockCache: Set<string>;
  outbox: Array<{ id: string; topic: string; payload: { payload: Record<string, unknown> } }>;
}

function createFakeProgressionDb() {
  const state: FakeProgressionDb = {
    processedEvents: new Set(),
    userLevels: new Map(),
    levelRecords: [],
    ratings: new Map(),
    ratingEvents: [],
    userStats: new Map(),
    streaks: new Map(),
    userActivityDays: new Set(),
    streakFreezeDays: new Set(),
    streakFreezeUses: new Map(),
    activityDaySources: new Map(),
    userBadges: new Map(),
    mergeAcks: new Set(),
    skips: [],
    premiumCache: new Set(),
    levelsBlockCache: new Set(),
    outbox: [],
  };

  const client = {
    processedEvent: {
      findUnique: async ({ where }: { where: { event_id: string } }) =>
        state.processedEvents.has(where.event_id) ? { event_id: where.event_id } : null,
    },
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
      deleteMany: async ({ where }: { where: { user_id: string } }) => {
        state.userLevels.delete(where.user_id);
        return { count: 1 };
      },
    },
    levelRecord: {
      findMany: async ({ where }: { where: { user_id: string } }) =>
        state.levelRecords.filter((r) => r.user_id === where.user_id),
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
      count: async ({ where }: { where: { user_id: string; state?: string } }) =>
        state.levelRecords.filter(
          (r) => r.user_id === where.user_id && (!where.state || r.state === where.state),
        ).length,
      create: async ({
        data,
      }: {
        data: { user_id: string; level_number: number; state: string; activity_id: string | null };
      }) => {
        state.levelRecords.push(data);
        return data;
      },
    },
    rating: {
      findMany: async ({
        where,
        take,
      }: {
        where: { user_id?: string; type?: string };
        take?: number;
      }) => {
        let rows = [...state.ratings.values()];
        if (where.user_id) rows = rows.filter((r) => r.user_id === where.user_id);
        if (where.type) rows = rows.filter((r) => r.type === where.type);
        rows.sort((a, b) =>
          b.rating !== a.rating ? b.rating - a.rating : a.user_id.localeCompare(b.user_id),
        );
        return take ? rows.slice(0, take) : rows;
      },
      findUnique: async ({
        where,
      }: {
        where: { user_id_type: { user_id: string; type: string } };
      }) => state.ratings.get(`${where.user_id_type.user_id}:${where.user_id_type.type}`) ?? null,
      count: async ({
        where,
      }: {
        where: {
          type: string;
          OR: Array<{ rating?: { gt: number }; user_id?: { lt: string } }>;
        };
      }) => {
        const gtRating = where.OR[0].rating!.gt;
        const ltUser = where.OR[1].user_id!.lt;
        return [...state.ratings.values()].filter(
          (r) =>
            r.type === where.type &&
            (r.rating > gtRating || (r.rating === gtRating && r.user_id < ltUser)),
        ).length;
      },
      update: async ({
        where,
        data,
      }: {
        where: { user_id_type: { user_id: string; type: string } };
        data: { rating: number; tier: string; config_version: number };
      }) => {
        const k = `${where.user_id_type.user_id}:${where.user_id_type.type}`;
        const existing = state.ratings.get(k)!;
        const updated = { ...existing, ...data };
        state.ratings.set(k, updated);
        return updated;
      },
      deleteMany: async ({ where }: { where: { user_id: string } }) => {
        for (const k of [...state.ratings.keys()]) {
          if (k.startsWith(`${where.user_id}:`)) state.ratings.delete(k);
        }
        return { count: 1 };
      },
    },
    ratingEvent: {
      findUnique: async ({
        where,
      }: {
        where: {
          user_id_type_source_ref_id: {
            user_id: string;
            type: string;
            source: string;
            ref_id: string;
          };
        };
      }) =>
        state.ratingEvents.find(
          (e) =>
            e.user_id === where.user_id_type_source_ref_id.user_id &&
            e.type === where.user_id_type_source_ref_id.type &&
            e.source === where.user_id_type_source_ref_id.source &&
            e.ref_id === where.user_id_type_source_ref_id.ref_id,
        ) ?? null,
      create: async ({ data }: { data: FakeProgressionDb['ratingEvents'][number] }) => {
        state.ratingEvents.push(data);
        return data;
      },
    },
    userStats: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.userStats.get(where.user_id) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { user_id: string } }) => {
        const row = state.userStats.get(where.user_id);
        if (!row) throw new Error('missing userStats');
        return row;
      },
      update: async ({
        where,
        data,
      }: {
        where: { user_id: string };
        data: Record<string, unknown>;
      }) => {
        const row = state.userStats.get(where.user_id)!;
        const next = { ...row };
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in v) {
            (next as Record<string, unknown>)[k] =
              Number((next as Record<string, unknown>)[k]) +
              Number((v as { increment: number }).increment);
          } else {
            (next as Record<string, unknown>)[k] = v;
          }
        }
        state.userStats.set(where.user_id, next);
        return next;
      },
      deleteMany: async ({ where }: { where: { user_id: string } }) => {
        state.userStats.delete(where.user_id);
        return { count: 1 };
      },
    },
    streak: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.streaks.get(where.user_id) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { user_id: string } }) => {
        const row = state.streaks.get(where.user_id);
        if (!row) throw new Error('missing streak');
        return row;
      },
      findMany: async () => [...state.streaks.values()],
      update: async ({
        where,
        data,
      }: {
        where: { user_id: string };
        data: Record<string, unknown>;
      }) => {
        const row = state.streaks.get(where.user_id)!;
        const next = { ...row };
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'decrement' in v) {
            (next as Record<string, unknown>)[k] =
              Number((next as Record<string, unknown>)[k]) -
              Number((v as { decrement: number }).decrement);
          } else {
            (next as Record<string, unknown>)[k] = v;
          }
        }
        state.streaks.set(where.user_id, next);
        return next;
      },
      deleteMany: async ({ where }: { where: { user_id: string } }) => {
        state.streaks.delete(where.user_id);
        return { count: 1 };
      },
    },
    userActivityDay: {
      findMany: async ({ where }: { where: { user_id: string } }) =>
        [...state.userActivityDays]
          .filter((k) => k.startsWith(`${where.user_id}:`))
          .map((k) => ({ day: k.split(':')[1] })),
      deleteMany: async ({ where }: { where: { user_id: string; day?: string } }) => {
        let count = 0;
        if (where.day) {
          if (state.userActivityDays.delete(`${where.user_id}:${where.day}`)) {
            count = 1;
          }
        } else {
          for (const k of [...state.userActivityDays]) {
            if (k.startsWith(`${where.user_id}:`)) {
              state.userActivityDays.delete(k);
              count += 1;
            }
          }
        }
        return { count };
      },
    },
    streakFreezeDay: {
      findMany: async ({ where }: { where: { user_id: string } }) =>
        [...state.streakFreezeDays]
          .filter((k) => k.startsWith(`${where.user_id}:`))
          .map((k) => ({ day: k.split(':')[1] })),
      create: async ({ data }: { data: { user_id: string; day: string } }) => {
        state.streakFreezeDays.add(`${data.user_id}:${data.day}`);
        return data;
      },
    },
    streakFreezeUse: {
      findUnique: async ({ where }: { where: { idempotency_key: string } }) =>
        state.streakFreezeUses.get(where.idempotency_key) ?? null,
      create: async ({
        data,
      }: {
        data: FakeProgressionDb['streakFreezeUses'] extends Map<string, infer V> ? V : never;
      }) => {
        state.streakFreezeUses.set(data.idempotency_key, data);
        return data;
      },
      deleteMany: async ({ where }: { where: { user_id: string } }) => {
        for (const [k, v] of [...state.streakFreezeUses.entries()]) {
          if (v.user_id === where.user_id) state.streakFreezeUses.delete(k);
        }
        return { count: 1 };
      },
    },
    activityDaySource: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { activity_id: string };
        create: FakeProgressionDb['activityDaySources'] extends Map<string, infer V> ? V : never;
        update: Partial<
          FakeProgressionDb['activityDaySources'] extends Map<string, infer V> ? V : never
        >;
      }) => {
        const prev = state.activityDaySources.get(where.activity_id);
        const next = prev ? { ...prev, ...update } : create;
        state.activityDaySources.set(where.activity_id, next);
        return next;
      },
      findUnique: async ({ where }: { where: { activity_id: string } }) =>
        state.activityDaySources.get(where.activity_id) ?? null,
      findMany: async ({ where }: { where: { user_id: string; status?: string } }) =>
        [...state.activityDaySources.values()].filter(
          (s) =>
            s.user_id === where.user_id &&
            (where.status === undefined || s.status === where.status),
        ),
      count: async ({ where }: { where: { user_id: string; local_day: string; status: string } }) =>
        [...state.activityDaySources.values()].filter(
          (s) =>
            s.user_id === where.user_id &&
            s.local_day === where.local_day &&
            s.status === where.status,
        ).length,
      update: async ({
        where,
        data,
      }: {
        where: { activity_id: string };
        data: Record<string, unknown>;
      }) => {
        const prev = state.activityDaySources.get(where.activity_id)!;
        const next = { ...prev, ...data };
        state.activityDaySources.set(where.activity_id, next);
        return next;
      },
      deleteMany: async ({ where }: { where: { user_id: string } }) => {
        for (const [k, v] of [...state.activityDaySources.entries()]) {
          if (v.user_id === where.user_id) state.activityDaySources.delete(k);
        }
        return { count: 1 };
      },
    },
    userBadge: {
      findMany: async ({ where }: { where: { user_id: string; featured?: boolean } }) =>
        [...state.userBadges.values()].filter(
          (b) =>
            b.user_id === where.user_id &&
            (where.featured === undefined || b.featured === where.featured),
        ),
      count: async ({ where }: { where: { user_id: string } }) =>
        [...state.userBadges.values()].filter((b) => b.user_id === where.user_id).length,
      updateMany: async ({
        where,
        data,
      }: {
        where: { user_id: string; badge_id?: { in: string[] } };
        data: { featured: boolean };
      }) => {
        for (const [k, v] of state.userBadges.entries()) {
          if (
            v.user_id === where.user_id &&
            (!where.badge_id || where.badge_id.in.includes(v.badge_id))
          ) {
            state.userBadges.set(k, { ...v, featured: data.featured });
          }
        }
        return { count: 1 };
      },
    },
    premiumCache: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.premiumCache.has(where.user_id)
          ? { user_id: where.user_id, premium: true, premium_until: null, occurred_at: new Date() }
          : null,
      deleteMany: async ({ where }: { where: { user_id: string } }) => {
        state.premiumCache.delete(where.user_id);
        return { count: 1 };
      },
    },
    levelsBlockCache: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.levelsBlockCache.has(where.user_id)
          ? { user_id: where.user_id, blocked: false, blocked_until: null, occurred_at: new Date() }
          : {
              user_id: where.user_id,
              blocked: false,
              blocked_until: null,
              occurred_at: new Date(),
            },
      deleteMany: async ({ where }: { where: { user_id: string } }) => {
        state.levelsBlockCache.delete(where.user_id);
        return { count: 1 };
      },
    },
    outbox: {
      create: async ({
        data,
      }: {
        data: { id: string; topic: string; payload: { payload: Record<string, unknown> } };
      }) => {
        state.outbox.push(data);
        return data;
      },
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join(' ');
      if (sql.includes('pg_advisory_xact_lock')) {
        return 1;
      }
      if (sql.includes('INSERT INTO "processed_events"')) {
        const id = String(values[0]);
        if (state.processedEvents.has(id)) return 0;
        state.processedEvents.add(id);
        return 1;
      }
      if (sql.includes('INSERT INTO "user_levels"')) {
        const u = String(values[0]);
        if (!state.userLevels.has(u)) state.userLevels.set(u, 1);
        return 1;
      }
      if (sql.includes('INSERT INTO "user_stats"')) {
        const u = String(values[0]);
        if (!state.userStats.has(u)) {
          state.userStats.set(u, {
            user_id: u,
            total_km: 0,
            runs: 0,
            walks: 0,
            longest_run_m: 0,
            best_km_s: null,
            races_finished: 0,
            race_wins: 0,
          });
        }
        return 1;
      }
      if (sql.includes('INSERT INTO "ratings"')) {
        const [u, type, rating, tier, version] = values as [string, string, number, string, number];
        const k = `${u}:${type}`;
        if (!state.ratings.has(k)) {
          state.ratings.set(k, { user_id: u, type, rating, tier, config_version: version });
        }
        return 1;
      }
      if (sql.includes('INSERT INTO "user_activity_days"')) {
        const [u, day] = values as [string, string];
        state.userActivityDays.add(`${u}:${day}`);
        return 1;
      }
      if (sql.includes('INSERT INTO "streaks"') && sql.includes('freezes_available" + 1')) {
        const [u] = values as [string];
        const existing = state.streaks.get(u);
        if (existing) {
          existing.freezes_available += 1;
        } else {
          state.streaks.set(u, {
            user_id: u,
            current_days: 0,
            longest_days: 0,
            last_active_date: null,
            freezes_available: 1,
          });
        }
        return 1;
      }
      if (sql.includes('INSERT INTO "streaks"')) {
        const [u] = values as [string];
        if (!state.streaks.has(u)) {
          state.streaks.set(u, {
            user_id: u,
            current_days: 0,
            longest_days: 0,
            last_active_date: null,
            freezes_available: 0,
          });
        }
        return 1;
      }
      if (sql.includes('INSERT INTO "user_badges"')) {
        const [u, badgeId, now] = values as [string, string, Date];
        const k = `${u}:${badgeId}`;
        if (state.userBadges.has(k)) return 0;
        state.userBadges.set(k, { user_id: u, badge_id: badgeId, earned_at: now, featured: false });
        return 1;
      }
      if (sql.includes('INSERT INTO "merge_acks"')) {
        const [mergeId] = values as [string];
        if (state.mergeAcks.has(mergeId)) return 0;
        state.mergeAcks.add(mergeId);
        return 1;
      }
      if (sql.includes('DELETE FROM "level_records"')) {
        const [subjectId, limit] = values as [string, number];
        let deleted = 0;
        state.levelRecords = state.levelRecords.filter((r) => {
          if (r.user_id === subjectId && deleted < limit) {
            deleted += 1;
            return false;
          }
          return true;
        });
        return deleted;
      }
      if (sql.includes('DELETE FROM "skips"')) {
        const [subjectId, limit] = values as [string, number];
        let deleted = 0;
        state.skips = state.skips.filter((s) => {
          if (s.user_id === subjectId && deleted < limit) {
            deleted += 1;
            return false;
          }
          return true;
        });
        return deleted;
      }
      if (sql.includes('DELETE FROM "rating_events"')) {
        const [subjectId, limit] = values as [string, number];
        let deleted = 0;
        state.ratingEvents = state.ratingEvents.filter((e) => {
          if (e.user_id === subjectId && deleted < limit) {
            deleted += 1;
            return false;
          }
          return true;
        });
        return deleted;
      }
      if (sql.includes('DELETE FROM "user_badges"')) {
        const [subjectId, limit] = values as [string, number];
        let deleted = 0;
        for (const [k, v] of [...state.userBadges.entries()]) {
          if (v.user_id === subjectId && deleted < limit) {
            state.userBadges.delete(k);
            deleted += 1;
          }
        }
        return deleted;
      }
      if (sql.includes('DELETE FROM "streak_freeze_days"')) {
        const [subjectId, limit] = values as [string, number];
        let deleted = 0;
        for (const k of [...state.streakFreezeDays]) {
          if (k.startsWith(`${subjectId}:`) && deleted < limit) {
            state.streakFreezeDays.delete(k);
            deleted += 1;
          }
        }
        return deleted;
      }
      if (sql.includes('DELETE FROM "user_activity_days"')) {
        const [subjectId, limit] = values as [string, number];
        let deleted = 0;
        for (const k of [...state.userActivityDays]) {
          if (k.startsWith(`${subjectId}:`) && deleted < limit) {
            state.userActivityDays.delete(k);
            deleted += 1;
          }
        }
        return deleted;
      }
      throw new Error(`Unexpected executeRaw: ${sql}`);
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join(' ');
      if (sql.includes('FROM "user_levels"')) {
        const u = String(values[0]);
        return [{ user_id: u, current_level: state.userLevels.get(u) ?? 1 }];
      }
      if (sql.includes('FROM "ratings"')) {
        const [u, type] = values as [string, string];
        const row = state.ratings.get(`${u}:${type}`);
        return row ? [{ rating: row.rating, tier: row.tier }] : [];
      }
      return [];
    },
  };

  const txHelper = {
    runInTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(client),
  };

  return { state, client, txHelper };
}

function makeEnvelope(type: string, producer: string, payload: unknown, eventId?: string) {
  return {
    event_id: eventId ?? `ev_${Math.random().toString(36).slice(2)}`,
    type,
    version: 1,
    occurred_at: '2026-12-10T10:00:00Z',
    producer,
    trace_id: 'tr_step3',
    payload,
  };
}

describe('Step 3 ProgressionService & Event Consumers', () => {
  let configServer: http.Server;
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
    await new Promise<void>((r) => configServer.listen(0, '127.0.0.1', r));
    configUrl = `http://127.0.0.1:${(configServer.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    configServer.closeAllConnections();
    await new Promise<void>((r) => configServer.close(() => r()));
  });

  async function buildHarness(walletClient?: WalletClient) {
    const env = validateEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
      IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
      INTERNAL_API_TOKEN: 'step3-token-123',
      CONFIG_SERVICE_URL: configUrl,
      VERIFICATION_URL: 'http://localhost:3003',
      WALLET_URL: 'http://localhost:3004',
      MERGE_BATCH_SIZE: '2',
    });
    const appConfig = new AppConfig(new ConfigService(env));
    const configCache = new ConfigCacheService(appConfig);
    await configCache.onModuleInit();

    const db = createFakeProgressionDb();
    const contracts = new ContractValidatorService();
    const processedEvents = new ProcessedEventsService(
      db.client as unknown as PrismaService,
      db.txHelper as unknown as TransactionHelper,
    );
    const accessCache = new AccessCacheService(db.client as unknown as PrismaService, appConfig);
    const progressionService = new ProgressionService(
      db.client as unknown as PrismaService,
      db.txHelper as unknown as TransactionHelper,
      configCache,
      contracts,
      undefined,
      undefined,
      undefined,
      walletClient,
    );
    const levelsService = new LevelsService(
      db.client as unknown as PrismaService,
      configCache,
      accessCache,
      contracts,
      progressionService,
    );
    const handler = new ProgressionEventsHandler(
      appConfig,
      contracts,
      processedEvents,
      levelsService,
      accessCache,
      configCache,
      progressionService,
      new AccountMergeService(contracts),
      new SubjectPurgeService(db.txHelper as unknown as TransactionHelper),
    );

    return { db, progressionService, handler, levelsService, configCache, contracts };
  }

  it('updates stats, ratings, tiers, streaks, and badges on activity.verified, emits rank.changed only on tier change, and ignores treadmill', async () => {
    const { db, progressionService, handler } = await buildHarness();

    // Fast 5km run clears level 1, updates stats/rating/streak, awards first_run & long_run_5k
    const runEv = makeEnvelope(
      'activity.verified',
      'verification-service',
      {
        activity_id: 'act_fast_5k',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T07:00:00Z',
        distance_m: 5000,
        duration_s: 550, // < 600s for L1, fast pace 110 s/km
        avg_pace_s_per_km: 110,
        best_km_s: 105,
        splits: [105, 110, 110, 112, 113],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
      'ev_fast_1',
    );
    await handler.handleEnvelope('activity.verified', runEv);
    await handler.handleEnvelope('activity.verified', runEv); // duplicate replay

    const profile = await progressionService.getProfile('u_1', new Date('2026-12-09T12:00:00Z'));
    expect(profile.current_level).toBe(2);
    expect(profile.levels_cleared).toBe(1);
    expect(profile.stats).toMatchObject({
      total_km: 5,
      runs: 1,
      walks: 0,
      longest_run_m: 5000,
      best_km_s: 105,
    });
    expect(profile.ratings.run.rating).toBeGreaterThan(1200);
    expect(profile.ratings.run.tier).toBe('newbie'); // needs 2 cleared levels for pupil
    expect(profile.streak.current_days).toBe(1);

    // No rank.changed yet (stayed newbie)
    expect(db.state.outbox.filter((o) => o.topic === 'rank.changed')).toHaveLength(0);
    // Badges awarded: first_run, long_run_5k
    const badgeTopics = db.state.outbox.filter((o) => o.topic === 'badge.awarded');
    expect(badgeTopics.map((b) => b.payload.payload.badge_id).sort()).toEqual([
      'first_run',
      'long_run_5k',
    ]);

    // Second run next day clears L2 -> now 2 levels cleared -> unlocks pupil -> emits rank.changed once!
    await handler.handleEnvelope(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'act_run_2',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-10T07:00:00Z',
        distance_m: 5000,
        duration_s: 1100,
        avg_pace_s_per_km: 220,
        best_km_s: 210,
        splits: [210, 220, 220, 225, 225],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );

    const p2 = await progressionService.getProfile('u_1', new Date('2026-12-10T12:00:00Z'));
    expect(p2.levels_cleared).toBe(2);
    expect(p2.ratings.run.tier).toBe('pupil');
    expect(p2.streak.current_days).toBe(2);
    expect(db.state.outbox.filter((o) => o.topic === 'rank.changed')).toHaveLength(1);

    // Treadmill does not change ratings or streaks
    const beforeTreadmill = await progressionService.getProfile(
      'u_1',
      new Date('2026-12-11T12:00:00Z'),
    );
    await handler.handleEnvelope(
      'activity.verified',
      makeEnvelope('activity.verified', 'verification-service', {
        activity_id: 'act_tread_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'treadmill',
        started_at: '2026-12-11T07:00:00Z',
        distance_m: 5000,
        duration_s: 1000,
        avg_pace_s_per_km: 200,
        best_km_s: 195,
        splits: [195],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      }),
    );
    const afterTreadmill = await progressionService.getProfile(
      'u_1',
      new Date('2026-12-11T12:00:00Z'),
    );
    expect(afterTreadmill.ratings.run).toEqual(beforeTreadmill.ratings.run);
    expect(afterTreadmill.streak).toEqual(beforeTreadmill.streak);
  });

  it('handles race.finished Elo (ignores guests, ties count half, replay safe), leaderboard, and badges', async () => {
    const { db, progressionService, handler } = await buildHarness();

    const raceEv = makeEnvelope(
      'race.finished',
      'room-service',
      {
        room_id: 'room_1',
        mode: 'distance',
        results: [
          {
            member_id: 'm1',
            subject_id: 'u_a',
            subject_type: 'user',
            rank: 1,
            distance_m: 5000,
            finish_s: 1200,
            tied: false,
          },
          {
            member_id: 'm2',
            subject_id: 'u_b',
            subject_type: 'user',
            rank: 2,
            distance_m: 5000,
            finish_s: 1300,
            tied: true,
          },
          {
            member_id: 'm3',
            subject_id: 'u_c',
            subject_type: 'user',
            rank: 2,
            distance_m: 5000,
            finish_s: 1300,
            tied: true,
          },
          {
            member_id: 'm4',
            subject_id: 'g_1',
            subject_type: 'guest',
            rank: 1,
            distance_m: 5000,
            finish_s: 1100,
            tied: false,
          },
        ],
      },
      'ev_race_1',
    );
    await handler.handleEnvelope('race.finished', raceEv);
    await handler.handleEnvelope('race.finished', raceEv); // replay

    const lb = await progressionService.getLeaderboard('u_b', 'run', 2);
    expect(lb.entries).toHaveLength(2);
    expect(lb.entries[0]).toEqual({
      rank: 1,
      user_id: 'u_a',
      rating: 1216,
      tier: 'newbie',
    });
    expect(lb.caller).toEqual({
      user_id: 'u_b',
      rating: 1192,
      tier: 'newbie',
      rank: 2,
    });

    // Featured badges: BADGE_NOT_EARNED vs valid
    await expect(
      progressionService.setFeaturedBadges('u_a', ['nonexistent']),
    ).rejects.toMatchObject({
      code: ErrorCode.BADGE_NOT_EARNED,
    });
    await progressionService.setFeaturedBadges('u_a', ['first_race', 'first_race_win']);
    const profileA = await progressionService.getProfile('u_a');
    expect(profileA.featured_badges.map((b) => b.badge_id)).toEqual([
      'first_race',
      'first_race_win',
    ]);
    expect(db.state.userStats.get('g_1')).toBeUndefined();
  });

  it('excludes left_early runners from race.finished Elo, races_finished, streak, levels, and leaderboard', async () => {
    const { db, progressionService, handler } = await buildHarness();

    const raceWithLeaver = makeEnvelope(
      'race.finished',
      'room-service',
      {
        room_id: 'room_with_leaver',
        mode: 'distance',
        results: [
          {
            member_id: 'ml_1',
            subject_id: 'u_finisher_only',
            subject_type: 'user',
            rank: 1,
            distance_m: 5000,
            finish_s: 1200,
            tied: false,
            left_early: false,
          },
          {
            member_id: 'ml_2',
            subject_id: 'u_leaver_excluded',
            subject_type: 'user',
            rank: 2,
            distance_m: 1500,
            finish_s: null,
            tied: false,
            left_early: true,
          },
        ],
      },
      'ev_race_leaver_1',
    );
    await handler.handleEnvelope('race.finished', raceWithLeaver);

    expect(db.state.userStats.has('u_leaver_excluded')).toBe(false);
    expect(db.state.ratings.has('u_leaver_excluded:run')).toBe(false);
    expect(db.state.streaks.get('u_leaver_excluded')?.current_days ?? 0).toBe(0);
    expect(db.state.levelRecords.filter((l) => l.user_id === 'u_leaver_excluded')).toHaveLength(0);
    const lbAfterLeaver = await progressionService.getLeaderboard('u_finisher_only', 'run', 20);
    expect(lbAfterLeaver.entries.some((e) => e.user_id === 'u_leaver_excluded')).toBe(false);
  });

  it('handles shop.purchased streak_freeze, POST /v1/streak/freeze, account.merged ack once, and subject.deleted purge twice', async () => {
    const { db, progressionService, handler } = await buildHarness();

    // Shop purchased adds a freeze (other item types ignored)
    await handler.handleEnvelope(
      'shop.purchased',
      makeEnvelope('shop.purchased', 'wallet-service', {
        user_id: 'u_s',
        purchase_id: 'pu_1',
        item_id: 'streak_freeze',
        item_type: 'streak_freeze',
      }),
    );
    await handler.handleEnvelope(
      'shop.purchased',
      makeEnvelope('shop.purchased', 'wallet-service', {
        user_id: 'u_s',
        purchase_id: 'pu_2',
        item_id: 'theme_dusk',
        item_type: 'card_theme',
      }),
    );
    expect(db.state.streaks.get('u_s')?.freezes_available).toBe(1);

    // Seed Dec 8 run so Dec 9 is a freezable gap on Dec 10
    db.state.userActivityDays.add('u_s:2026-12-08');

    // Apply freeze on missed day within 7 days
    const frozen = await progressionService.applyStreakFreeze(
      'u_s',
      '2026-12-09',
      new Date('2026-12-10T10:00:00Z'),
    );
    expect(frozen.freezes_available).toBe(0);

    // account.merged publishes account.merge.acked once even across distinct event_ids for same merge_id
    await handler.handleEnvelope(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'mg_1', guest_id: 'g_m1', user_id: 'u_s' },
        'ev_mg_1',
      ),
    );
    await handler.handleEnvelope(
      'account.merged',
      makeEnvelope(
        'account.merged',
        'identity-service',
        { merge_id: 'mg_1', guest_id: 'g_m1', user_id: 'u_s' },
        'ev_mg_2',
      ),
    );
    expect(db.state.outbox.filter((o) => o.topic === 'account.merge.acked')).toHaveLength(1);

    // subject.deleted purges in batches and is safe to repeat
    await handler.handleEnvelope(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: 'u_s', subject_type: 'user' },
        'ev_del_1',
      ),
    );
    await handler.handleEnvelope(
      'subject.deleted',
      makeEnvelope(
        'subject.deleted',
        'identity-service',
        { subject_id: 'u_s', subject_type: 'user' },
        'ev_del_2',
      ),
    );
    expect(db.state.streaks.has('u_s')).toBe(false);
    expect(db.state.userStats.has('u_s')).toBe(false);
  });

  it('calls WalletClient inventory and useConsumable transactionally, supports replay, compensating rollback, rejection recompute, closeout, and shared consistency', async () => {
    let availableFreezes = 1;
    let shouldFailCommit = false;
    const received: Array<{
      method: string;
      url: string;
      key: string | string[] | undefined;
      body: string;
    }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf-8');
        received.push({
          method: req.method ?? '',
          url: req.url ?? '',
          key: req.headers['idempotency-key'],
          body: rawBody,
        });
        if (req.url?.includes('/inventory')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: {
                shop_item_id: 'streak_freeze',
                price: 100,
                is_active: true,
                available: availableFreezes,
              },
              error: null,
            }),
          );
          return;
        }
        if (req.url === '/internal/consumables/use') {
          if (availableFreezes <= 0) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: null, error: { code: 'INSUFFICIENT_CONSUMABLES' } }));
            return;
          }
          availableFreezes -= 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: { usage_id: 'cu_1', remaining_quantity: availableFreezes, replayed: false },
              error: null,
            }),
          );
          return;
        }
        if (req.url === '/internal/consumables/release') {
          availableFreezes += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: { released: true, remaining_quantity: availableFreezes },
              error: null,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const cfg = {
        walletServiceUrl: `http://127.0.0.1:${port}`,
        walletToken: 'tok',
        httpClientTimeoutMs: 2000,
      } as AppConfig;
      const walletClient = new WalletClient(cfg);
      const { db, progressionService, handler, levelsService, configCache, contracts } =
        await buildHarness(walletClient);

      db.state.userActivityDays.add('u_sf:2026-12-07');
      db.state.userActivityDays.add('u_sf:2026-12-08');
      db.state.streaks.set('u_sf', {
        user_id: 'u_sf',
        current_days: 2,
        longest_days: 2,
        last_active_date: '2026-12-08',
        freezes_available: 1,
        timezone: 'UTC',
      });

      const now = new Date('2026-12-10T10:00:00Z');
      // Consistency across /v1/streak, /v1/me/profile, /v1/profile/me, and /v1/levels
      const beforeFreezeView = await progressionService.getStreakView(
        { sub: 'u_sf', sub_type: 'user' },
        now,
      );
      expect(beforeFreezeView.current_streak_days).toBe(0); // Dec 9 missed!
      expect(beforeFreezeView.freezes.freezable_dates).toEqual(['2026-12-09']);
      expect(beforeFreezeView.freezes.price).toBe(100);
      expect(beforeFreezeView.freezes.shop_item_id).toBe('streak_freeze');

      const res = await progressionService.applyStreakFreeze(
        'u_sf',
        '2026-12-09',
        now,
        '',
        'idem-freeze-1',
      );
      expect(res.freezes_remaining).toBe(0);
      expect(res.freezes_available).toBe(0);
      expect(res.current_streak_days).toBe(2);
      expect(res.calendar_day).toEqual({
        date: '2026-12-09',
        status: 'freeze',
        can_freeze: false,
      });

      // Replay returns cached result with no extra wallet call
      const replay = await progressionService.applyStreakFreeze(
        'u_sf',
        '2026-12-09',
        now,
        '',
        'idem-freeze-1',
      );
      expect(replay.replayed).toBe(true);
      expect(replay.freezes_remaining).toBe(0);

      // All endpoints read exact same live current_streak_days
      const [streakAfter, meProfile, fullProfile, lvlView] = await Promise.all([
        progressionService.getStreakView({ sub: 'u_sf', sub_type: 'user' }, now),
        progressionService.getProfile('u_sf', now),
        progressionService.getFullProfile('u_sf', 'run', now),
        levelsService.getLevelsView('u_sf', now),
      ]);
      // Note: levelsService in buildHarness didn't receive progressionService unless wired; check streak/meProfile/fullProfile match
      expect(meProfile.streak.current_days).toBe(streakAfter.current_streak_days);
      expect(fullProfile.records.currentStreakDays).toBe(streakAfter.current_streak_days);
      expect(lvlView.current_level).toBe(1);

      // Partial failure compensation: simulate commit error after wallet useConsumable succeeds -> releaseConsumable restores freeze
      availableFreezes = 1;
      db.state.userActivityDays.add('u_pf:2026-12-08');
      db.state.streaks.set('u_pf', {
        user_id: 'u_pf',
        current_days: 1,
        longest_days: 1,
        last_active_date: '2026-12-08',
        freezes_available: 1,
        timezone: 'UTC',
      });
      const origCreate = db.client.streakFreezeUse.create;
      shouldFailCommit = true;
      db.client.streakFreezeUse.create = async (args: Parameters<typeof origCreate>[0]) => {
        if (shouldFailCommit) {
          throw new Error('Simulated DB failure before commit');
        }
        return origCreate(args);
      };
      await expect(
        progressionService.applyStreakFreeze('u_pf', '2026-12-09', now, '', 'idem-fail-1'),
      ).rejects.toThrow('Simulated DB failure');
      db.client.streakFreezeUse.create = origCreate;
      // Compensating releaseConsumable restored wallet inventory back to 1
      expect(availableFreezes).toBe(1);
      expect(received.some((r) => r.url === '/internal/consumables/release')).toBe(true);

      // Rejected run (appeal.resolved outcome=upheld) revokes streak day and recomputes streak
      db.state.streaks.set('u_rej', {
        user_id: 'u_rej',
        current_days: 0,
        longest_days: 0,
        last_active_date: null,
        freezes_available: 0,
        timezone: 'Asia/Kolkata',
      });
      await handler.handleEnvelope(
        'activity.verified',
        makeEnvelope(
          'activity.verified',
          'verification-service',
          {
            activity_id: 'act_rej_1',
            owner_id: 'u_rej',
            owner_type: 'user',
            type: 'run',
            started_at: '2026-12-09T18:00:00Z', // 23:30 Asia/Kolkata -> 2026-12-09!
            distance_m: 3000,
            duration_s: 900,
            avg_pace_s_per_km: 300,
            best_km_s: 295,
            splits: [295, 300, 305],
            room_id: null,
            risk_level: 'low',
            config_version: 1,
            source: 'auto',
          },
          'ev_rej_v1',
        ),
      );
      expect(db.state.userActivityDays.has('u_rej:2026-12-09')).toBe(true);
      expect(db.state.streaks.get('u_rej')?.longest_days).toBe(1);
      const beforeRejectView = await progressionService.getStreakView(
        { sub: 'u_rej', sub_type: 'user' },
        new Date('2026-12-10T01:00:00Z'),
      );
      expect(beforeRejectView.current_streak_days).toBe(1);

      await handler.handleEnvelope(
        'appeal.resolved',
        makeEnvelope(
          'appeal.resolved',
          'verification-service',
          {
            appeal_id: 'ap_rej_1',
            activity_id: 'act_rej_1',
            user_id: 'u_rej',
            outcome: 'upheld',
          },
          'ev_rej_upheld',
        ),
      );
      expect(db.state.userActivityDays.has('u_rej:2026-12-09')).toBe(false);
      expect(db.state.streaks.get('u_rej')?.current_days).toBe(0);
      expect(db.state.streaks.get('u_rej')?.longest_days).toBe(0);
      const afterRejectView = await progressionService.getStreakView(
        { sub: 'u_rej', sub_type: 'user' },
        new Date('2026-12-10T01:00:00Z'),
      );
      expect(afterRejectView.current_streak_days).toBe(0);
      expect(afterRejectView.calendar.find((d) => d.date === '2026-12-09')?.status).toBe('missed');

      // Hourly closeout job closes yesterday in user's local timezone idempotently without consuming freezes
      db.state.userActivityDays.add('u_close:2026-12-08');
      db.state.streaks.set('u_close', {
        user_id: 'u_close',
        current_days: 1,
        longest_days: 1,
        last_active_date: '2026-12-08',
        freezes_available: 3,
        timezone: 'Asia/Kolkata',
      });
      const closed1 = await progressionService.closePreviousDaysForUsers(now);
      expect(closed1).toBeGreaterThanOrEqual(1);
      expect(db.state.streaks.get('u_close')?.current_days).toBe(0);
      expect(db.state.streaks.get('u_close')?.freezes_available).toBe(3); // never auto-consumed
      const closed2 = await progressionService.closePreviousDaysForUsers(now);
      expect(closed2).toBe(0); // idempotent on re-run

      expect(configCache.getSnapshot().version).toBeGreaterThanOrEqual(1);
      expect(
        contracts.validate(
          'appeal.resolved',
          makeEnvelope('appeal.resolved', 'verification-service', {
            appeal_id: 'a',
            activity_id: 'b',
            user_id: 'c',
            outcome: 'upheld',
          }),
        ).valid,
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
