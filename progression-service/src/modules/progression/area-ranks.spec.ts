import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as jose from 'jose';
import * as request from 'supertest';
import { ProgressionConfig } from '../../common/config/progression-config.types';
import {
  computeHighestClearedLevel,
  computeLevelProgress,
  computeRankDelta,
  computeTierDetails,
  computeVerified10kSeconds,
  evaluateLevelsView,
} from '../../domain';
import { AreaRankSnapshotJob } from '../jobs/area-rank-snapshot.job';
import { AreaRanksService } from './area-ranks.service';
import { ProgressionService } from './progression.service';

function loadSampleConfig(): ProgressionConfig {
  const filePath = path.resolve(__dirname, '../../../config/progression-config.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProgressionConfig;
}

interface FakeAreaDb {
  areaScopes: Array<{ scope: string; label: string; display_order: number; enabled: boolean }>;
  userArea: Map<
    string,
    {
      user_id: string;
      consent_enabled: boolean;
      city: string | null;
      state: string | null;
      country: string | null;
      display_name: string | null;
      avatar_url: string | null;
      area_updated_at: Date | null;
      updated_at: Date;
    }
  >;
  leaderboardRankings: Map<
    string,
    {
      mode: string;
      scope: string;
      scope_key: string;
      user_id: string;
      elo: number;
      sort_score: number;
      metric_value: number | null;
      tier: string;
      achieved_at: Date;
      updated_at: Date;
    }
  >;
  areaRankSnapshots: Array<{
    user_id: string;
    mode: string;
    scope: string;
    scope_key: string;
    rank: number;
    total: number;
    snapshot_date: string;
    created_at: Date;
  }>;
  userLevels: Map<string, number>;
  levelRecords: Array<{ user_id: string; level_number: number; state: string }>;
  ratings: Map<
    string,
    {
      user_id: string;
      type: string;
      rating: number;
      tier: string;
      achieved_at: Date;
      updated_at: Date;
    }
  >;
  userStats: Map<
    string,
    {
      user_id: string;
      total_km: number;
      runs: number;
      walks: number;
      longest_run_m: number;
      best_km_s: number | null;
      best_km_activity_id: string | null;
      best_10k_s: number | null;
      best_10k_achieved_at: Date | null;
      best_10k_activity_id: string | null;
      best_10k_walk_s: number | null;
      best_10k_walk_achieved_at: Date | null;
      races_finished: number;
      race_wins: number;
    }
  >;
  streaks: Map<
    string,
    { user_id: string; current_days: number; longest_days: number; freezes_available: number }
  >;
  userBadges: Array<{ user_id: string; badge_id: string; earned_at: Date; featured: boolean }>;
  levelsBlockCache: Map<string, { user_id: string; blocked: boolean; blocked_until: Date | null }>;
  premiumCache: Map<string, { user_id: string; premium: boolean; premium_until: Date | null }>;
}

function createFakeAreaPrisma() {
  const state: FakeAreaDb = {
    areaScopes: [
      { scope: 'city', label: 'City', display_order: 1, enabled: true },
      { scope: 'state', label: 'State', display_order: 2, enabled: true },
      { scope: 'country', label: 'Country', display_order: 3, enabled: true },
      { scope: 'distance_10k', label: '10K Distance', display_order: 4, enabled: true },
    ],
    userArea: new Map(),
    leaderboardRankings: new Map(),
    areaRankSnapshots: [],
    userLevels: new Map(),
    levelRecords: [],
    ratings: new Map(),
    userStats: new Map(),
    streaks: new Map(),
    userBadges: [],
    levelsBlockCache: new Map(),
    premiumCache: new Map(),
  };

  const rankingKey = (m: string, s: string, sk: string, u: string) => `${m}|${s}|${sk}|${u}`;

  const client = {
    $connect: async () => undefined,
    $disconnect: async () => undefined,
    $queryRaw: async () => [{ acquired: true }],
    $executeRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      const snapshotDate = String(values[0] ?? '');
      const now = values[1] instanceof Date ? values[1] : new Date();
      // Group leaderboardRankings by (mode, scope, scope_key) and upsert snapshot rows
      const groups = new Map<
        string,
        Array<typeof state.leaderboardRankings extends Map<string, infer V> ? V : never>
      >();
      for (const row of state.leaderboardRankings.values()) {
        const gKey = `${row.mode}|${row.scope}|${row.scope_key}`;
        const arr = groups.get(gKey) ?? [];
        arr.push(row);
        groups.set(gKey, arr);
      }
      let written = 0;
      for (const rows of groups.values()) {
        rows.sort((a, b) =>
          b.sort_score !== a.sort_score
            ? b.sort_score - a.sort_score
            : a.achieved_at.getTime() !== b.achieved_at.getTime()
              ? a.achieved_at.getTime() - b.achieved_at.getTime()
              : a.user_id.localeCompare(b.user_id),
        );
        const total = rows.length;
        rows.forEach((r, idx) => {
          const rank = idx + 1;
          const existingIdx = state.areaRankSnapshots.findIndex(
            (s) =>
              s.user_id === r.user_id &&
              s.mode === r.mode &&
              s.scope === r.scope &&
              s.scope_key === r.scope_key &&
              s.snapshot_date === snapshotDate,
          );
          const snap = {
            user_id: r.user_id,
            mode: r.mode,
            scope: r.scope,
            scope_key: r.scope_key,
            rank,
            total,
            snapshot_date: snapshotDate,
            created_at: now,
          };
          if (existingIdx >= 0) {
            state.areaRankSnapshots[existingIdx] = snap;
          } else {
            state.areaRankSnapshots.push(snap);
          }
          written += 1;
        });
      }
      return written;
    },
    $transaction: undefined as unknown as <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>,
    areaScope: {
      findMany: async () => [...state.areaScopes].sort((a, b) => a.display_order - b.display_order),
      findUnique: async ({ where }: { where: { scope: string } }) =>
        state.areaScopes.find((s) => s.scope === where.scope) ?? null,
    },
    userArea: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.userArea.get(where.user_id) ?? null,
      findMany: async ({ where }: { where: { user_id: { in: string[] } } }) =>
        where.user_id.in
          .map((id) => state.userArea.get(id))
          .filter((x): x is NonNullable<typeof x> => Boolean(x)),
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { user_id: string };
        create: NonNullable<FakeAreaDb['userArea'] extends Map<string, infer V> ? V : never>;
        update: Partial<
          NonNullable<FakeAreaDb['userArea'] extends Map<string, infer V> ? V : never>
        >;
      }) => {
        const existing = state.userArea.get(where.user_id);
        const next = existing ? { ...existing, ...update } : create;
        state.userArea.set(where.user_id, next);
        return next;
      },
    },
    leaderboardRanking: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: {
          mode_scope_scope_key_user_id: {
            mode: string;
            scope: string;
            scope_key: string;
            user_id: string;
          };
        };
        create: NonNullable<
          FakeAreaDb['leaderboardRankings'] extends Map<string, infer V> ? V : never
        >;
        update: Partial<
          NonNullable<FakeAreaDb['leaderboardRankings'] extends Map<string, infer V> ? V : never>
        >;
      }) => {
        const k = rankingKey(
          where.mode_scope_scope_key_user_id.mode,
          where.mode_scope_scope_key_user_id.scope,
          where.mode_scope_scope_key_user_id.scope_key,
          where.mode_scope_scope_key_user_id.user_id,
        );
        const existing = state.leaderboardRankings.get(k);
        const next = existing ? { ...existing, ...update } : create;
        state.leaderboardRankings.set(k, next);
        return next;
      },
      deleteMany: async ({
        where,
      }: {
        where: { user_id: string; mode?: string; scope?: string | { in: string[] } };
      }) => {
        let count = 0;
        for (const [k, row] of state.leaderboardRankings.entries()) {
          if (row.user_id !== where.user_id) continue;
          if (where.mode && row.mode !== where.mode) continue;
          if (typeof where.scope === 'string' && row.scope !== where.scope) continue;
          if (
            where.scope &&
            typeof where.scope === 'object' &&
            !where.scope.in.includes(row.scope)
          ) {
            continue;
          }
          state.leaderboardRankings.delete(k);
          count += 1;
        }
        return { count };
      },
      findUnique: async ({
        where,
      }: {
        where: {
          mode_scope_scope_key_user_id: {
            mode: string;
            scope: string;
            scope_key: string;
            user_id: string;
          };
        };
      }) => {
        const p = where.mode_scope_scope_key_user_id;
        return (
          state.leaderboardRankings.get(rankingKey(p.mode, p.scope, p.scope_key, p.user_id)) ?? null
        );
      },
      count: async ({
        where,
      }: {
        where: {
          mode: string;
          scope: string;
          scope_key: string;
          OR?: Array<{
            sort_score?: { gt: number };
            achieved_at?: { lt: Date };
            user_id?: { lt: string };
          }>;
        };
      }) => {
        const rows = [...state.leaderboardRankings.values()].filter(
          (r) =>
            r.mode === where.mode && r.scope === where.scope && r.scope_key === where.scope_key,
        );
        if (!where.OR) return rows.length;
        const gtScore = where.OR[0].sort_score!.gt;
        const ltTime = where.OR[1].achieved_at!.lt.getTime();
        const ltUser = where.OR[2].user_id!.lt;
        return rows.filter(
          (r) =>
            r.sort_score > gtScore ||
            (r.sort_score === gtScore && r.achieved_at.getTime() < ltTime) ||
            (r.sort_score === gtScore && r.achieved_at.getTime() === ltTime && r.user_id < ltUser),
        ).length;
      },
      findMany: async ({
        where,
        take,
      }: {
        where: {
          mode: string;
          scope: string;
          scope_key: string;
          OR?: Array<{
            sort_score?: { lt: number };
            achieved_at?: { gt: Date };
            user_id?: { gt: string };
          }>;
        };
        take: number;
      }) => {
        let rows = [...state.leaderboardRankings.values()].filter(
          (r) =>
            r.mode === where.mode && r.scope === where.scope && r.scope_key === where.scope_key,
        );
        if (where.OR) {
          const ltScore = where.OR[0].sort_score!.lt;
          const gtTime = where.OR[1].achieved_at!.gt.getTime();
          const gtUser = where.OR[2].user_id!.gt;
          rows = rows.filter(
            (r) =>
              r.sort_score < ltScore ||
              (r.sort_score === ltScore && r.achieved_at.getTime() > gtTime) ||
              (r.sort_score === ltScore &&
                r.achieved_at.getTime() === gtTime &&
                r.user_id > gtUser),
          );
        }
        rows.sort((a, b) =>
          b.sort_score !== a.sort_score
            ? b.sort_score - a.sort_score
            : a.achieved_at.getTime() !== b.achieved_at.getTime()
              ? a.achieved_at.getTime() - b.achieved_at.getTime()
              : a.user_id.localeCompare(b.user_id),
        );
        return rows.slice(0, take);
      },
    },
    areaRankSnapshot: {
      findFirst: async ({
        where,
      }: {
        where: {
          user_id: string;
          mode: string;
          scope: string;
          scope_key: string;
          snapshot_date: { lt: string };
        };
      }) => {
        const matches = state.areaRankSnapshots
          .filter(
            (s) =>
              s.user_id === where.user_id &&
              s.mode === where.mode &&
              s.scope === where.scope &&
              s.scope_key === where.scope_key &&
              s.snapshot_date < where.snapshot_date.lt,
          )
          .sort((a, b) => b.snapshot_date.localeCompare(a.snapshot_date));
        return matches[0] ?? null;
      },
    },
    userLevel: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.userLevels.has(where.user_id)
          ? { user_id: where.user_id, current_level: state.userLevels.get(where.user_id)! }
          : null,
    },
    levelRecord: {
      findMany: async ({ where }: { where: { user_id: string } }) =>
        state.levelRecords.filter((r) => r.user_id === where.user_id),
      count: async ({ where }: { where: { user_id: string; state?: string } }) =>
        state.levelRecords.filter(
          (r) => r.user_id === where.user_id && (!where.state || r.state === where.state),
        ).length,
    },
    rating: {
      findMany: async ({ where }: { where: { user_id?: string; type?: string } }) =>
        [...state.ratings.values()].filter(
          (r) =>
            (!where.user_id || r.user_id === where.user_id) &&
            (!where.type || r.type === where.type),
        ),
      findUnique: async ({
        where,
      }: {
        where: { user_id_type: { user_id: string; type: string } };
      }) => state.ratings.get(`${where.user_id_type.user_id}:${where.user_id_type.type}`) ?? null,
    },
    userStats: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.userStats.get(where.user_id) ?? null,
    },
    streak: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.streaks.get(where.user_id) ?? null,
    },
    userBadge: {
      findMany: async ({ where }: { where: { user_id: string; featured?: boolean } }) =>
        state.userBadges.filter(
          (b) =>
            b.user_id === where.user_id &&
            (where.featured === undefined || b.featured === where.featured),
        ),
      count: async ({ where }: { where: { user_id: string } }) =>
        state.userBadges.filter((b) => b.user_id === where.user_id).length,
    },
    levelsBlockCache: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.levelsBlockCache.get(where.user_id) ?? null,
    },
    premiumCache: {
      findUnique: async ({ where }: { where: { user_id: string } }) =>
        state.premiumCache.get(where.user_id) ?? null,
    },
    outbox: {
      count: async () => 0,
      findMany: async () => [],
    },
  };

  client.$transaction = async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(client);
  return { state, client };
}

describe('Multi-scope Area Ranks, Profile & Extended Leaderboard', () => {
  const config = loadSampleConfig();
  let jwksServer: http.Server;
  let app: INestApplication;
  let areaRanksService: AreaRanksService;
  let progressionService: ProgressionService;
  let snapshotJob: AreaRankSnapshotJob;
  let fakeDb: ReturnType<typeof createFakeAreaPrisma>;
  let privateKey: jose.KeyLike;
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
    await new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r));

    process.env.NODE_ENV = 'test';
    process.env.SKIP_DB_CONNECT = 'true';
    process.env.DISABLE_RABBITMQ = 'true';
    process.env.OUTBOX_POLL_INTERVAL_MS = '60000';
    process.env.SKIP_CONFIG_FETCH = 'true';
    process.env.CONFIG_FALLBACK_PATH = path.resolve(
      __dirname,
      '../../../config/progression-config.json',
    );
    process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/db';
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = `http://127.0.0.1:${(jwksServer.address() as { port: number }).port}/.well-known/jwks.json`;
    process.env.INTERNAL_API_TOKEN = 'unit-area-token';
    process.env.CONFIG_SERVICE_URL = 'http://127.0.0.1:3007';
    process.env.VERIFICATION_URL = 'http://127.0.0.1:3003';
    process.env.WALLET_URL = 'http://127.0.0.1:3004';

    fakeDb = createFakeAreaPrisma();

    const { AppModule } = await import('../../app.module');
    const { configureApp } = await import('../../app.setup');
    const { PrismaService } = await import('../../prisma/prisma.service');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(fakeDb.client)
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    areaRanksService = app.get(AreaRanksService);
    progressionService = app.get(ProgressionService);
    snapshotJob = app.get(AreaRankSnapshotJob);
  });

  afterAll(async () => {
    await app?.close();
    jwksServer?.closeAllConnections();
    await new Promise<void>((r) => jwksServer.close(() => r()));
    process.env = originalEnv;
  });

  beforeEach(() => {
    fakeDb.state.areaScopes = [
      { scope: 'city', label: 'City', display_order: 1, enabled: true },
      { scope: 'state', label: 'State', display_order: 2, enabled: true },
      { scope: 'country', label: 'Country', display_order: 3, enabled: true },
      { scope: 'distance_10k', label: '10K Distance', display_order: 4, enabled: true },
    ];
    fakeDb.state.userArea.clear();
    fakeDb.state.leaderboardRankings.clear();
    fakeDb.state.areaRankSnapshots = [];
    fakeDb.state.userLevels.clear();
    fakeDb.state.levelRecords = [];
    fakeDb.state.ratings.clear();
    fakeDb.state.userStats.clear();
    fakeDb.state.streaks.clear();
    fakeDb.state.userBadges = [];
    fakeDb.state.levelsBlockCache.clear();
    fakeDb.state.premiumCache.clear();
  });

  it('computes delta math (up, down, none, new), 10K splits, tier details, and shared level progress', () => {
    expect(computeRankDelta(5, 2)).toBe(3); // moved up 3
    expect(computeRankDelta(2, 6)).toBe(-4); // moved down 4
    expect(computeRankDelta(3, 3)).toBe(0); // unchanged
    expect(computeRankDelta(null, 1)).toBeNull(); // new
    expect(computeRankDelta(2, null)).toBeNull(); // unrated

    // Rolling 10-km split window vs <10k
    expect(computeVerified10kSeconds({ distanceM: 9500, durationS: 2500 })).toBeNull();
    expect(
      computeVerified10kSeconds({
        distanceM: 12000,
        durationS: 3400,
        splits: [300, 300, 290, 280, 280, 280, 280, 280, 280, 280, 270, 270],
      }),
    ).toBe(2790);

    // Config-driven tier details + walk cap
    const runTier = computeTierDetails({
      rating: 1350,
      levelsClearedCount: 2,
      type: 'run',
      config,
    });
    expect(runTier.tier).toEqual({ id: 'pupil', name: 'Pupil', order: 2 });
    expect(runTier.requiresLevelsForNextTier).toBe(true);
    expect(runTier.requiredLevelForNextTier).toBe(4);

    // Shared level progress agrees between GET /v1/levels and profile logic
    const records = [
      { level_number: 1, state: 'cleared' },
      { level_number: 2, state: 'skipped' },
    ];
    expect(computeHighestClearedLevel(records)).toBe(1); // skips are NOT cleared
    const shared = computeLevelProgress({
      currentLevel: 3,
      records,
      config,
      longestRunM: 1500,
    });
    const levelsView = evaluateLevelsView({
      currentLevel: 3,
      records,
      config,
      isPremium: false,
      isBlocked: false,
      longestRunM: 1500,
    });
    expect(levelsView.level_progress).toEqual(shared);
    expect(shared).toEqual({
      levelId: 'level_3',
      order: 3,
      title: 'Level 3',
      objective: '3.0 km under 27:00',
      rewardCoins: 50,
      progressPct: 50,
      progressLabel: '1.5 / 3.0 km',
    });
  });

  it('enforces auth, rejects raw coordinates, and toggles consent + area deletion', async () => {
    const guestJwt = await signJwt('g_area', 'guest');
    const userJwt = await signJwt('u_auth', 'user');

    await request(app.getHttpServer()).get('/v1/profile/me').expect(401);
    await request(app.getHttpServer())
      .get('/v1/profile/me')
      .set('Authorization', `Bearer ${guestJwt}`)
      .expect(403);
    await request(app.getHttpServer())
      .patch('/v1/profile/area-ranks')
      .set('Authorization', `Bearer ${guestJwt}`)
      .send({ enabled: true, area: { city: 'Bengaluru', state: 'Karnataka', country: 'IN' } })
      .expect(403);

    // Rejects raw coordinates (strict allowlist)
    await request(app.getHttpServer())
      .patch('/v1/profile/area-ranks')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({
        enabled: true,
        area: { city: 'Bengaluru', state: 'Karnataka', country: 'IN' },
        lat: 12.97,
        lng: 77.59,
      })
      .expect(422);

    // Rejects enabling without area when none is stored
    await request(app.getHttpServer())
      .patch('/v1/profile/area-ranks')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ enabled: true, area: null })
      .expect(422);

    // Enable with city/state/country (no coordinates stored)
    const enabledRes = await request(app.getHttpServer())
      .patch('/v1/profile/area-ranks')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ enabled: true, area: { city: 'Bengaluru', state: 'Karnataka', country: 'in' } })
      .expect(200);
    expect(enabledRes.body.data.enabled).toBe(true);
    expect(enabledRes.body.data.area).toEqual({
      city: 'Bengaluru',
      state: 'Karnataka',
      country: 'IN',
    });
    expect(Object.keys(fakeDb.state.userArea.get('u_auth')!)).not.toContain('lat');
    expect(Object.keys(fakeDb.state.userArea.get('u_auth')!)).not.toContain('lng');

    // Disable removes stored area and returns enabled=false, items=[]
    const disabledRes = await request(app.getHttpServer())
      .patch('/v1/profile/area-ranks')
      .set('Authorization', `Bearer ${userJwt}`)
      .send({ enabled: false, area: null })
      .expect(200);
    expect(disabledRes.body.data.enabled).toBe(false);
    expect(disabledRes.body.data.area).toBeNull();
    expect(disabledRes.body.data.areaRanks).toEqual({ enabled: false, items: [] });
    expect(fakeDb.state.userArea.get('u_auth')?.city).toBeNull();
  });

  it('config-driven scopes control areaRanks.items order and snapshot job computes deltas', async () => {
    const t0 = new Date('2026-12-17T10:00:00Z');
    const t1 = new Date('2026-12-18T10:00:00Z');
    const userJwt = await signJwt('u_blr_a', 'user');

    // Two verified users in Bengaluru
    for (const [id, name, elo, best10k] of [
      ['u_blr_a', 'Aarav', 1400, 2900],
      ['u_blr_b', 'Riya', 1500, 2700],
    ] as const) {
      fakeDb.state.userStats.set(id, {
        user_id: id,
        total_km: 15,
        runs: 2,
        walks: 0,
        longest_run_m: 10000,
        best_km_s: 260,
        best_km_activity_id: `a_${id}`,
        best_10k_s: best10k,
        best_10k_achieved_at: t0,
        best_10k_activity_id: `a10_${id}`,
        best_10k_walk_s: null,
        best_10k_walk_achieved_at: null,
        races_finished: 0,
        race_wins: 0,
      });
      fakeDb.state.ratings.set(`${id}:run`, {
        user_id: id,
        type: 'run',
        rating: elo,
        tier: 'specialist',
        achieved_at: t0,
        updated_at: t0,
      });
      fakeDb.state.userArea.set(id, {
        user_id: id,
        consent_enabled: true,
        city: 'Bengaluru',
        state: 'Karnataka',
        country: 'IN',
        display_name: name,
        avatar_url: null,
        area_updated_at: t0,
        updated_at: t0,
      });
      await areaRanksService.syncUserRankings(id, t0);
    }

    // Take day-1 snapshot (u_blr_a is rank 2 behind u_blr_b)
    const snap1 = await snapshotJob.runDailySnapshotJob(t0);
    expect(snap1.skipped).toBe(false);
    expect(snap1.rowsWritten).toBeGreaterThan(0);
    // Re-running snapshot on same date is idempotent
    const snap1Again = await snapshotJob.runDailySnapshotJob(t0);
    expect(snap1Again.rowsWritten).toBe(snap1.rowsWritten);

    // Next day, u_blr_a overtakes u_blr_b -> delta should be +1
    fakeDb.state.ratings.set('u_blr_a:run', {
      user_id: 'u_blr_a',
      type: 'run',
      rating: 1650,
      tier: 'expert',
      achieved_at: t1,
      updated_at: t1,
    });
    await areaRanksService.syncUserRankings('u_blr_a', t1);

    const profRes = await request(app.getHttpServer())
      .get('/v1/profile/me?mode=run')
      .set('Authorization', `Bearer ${userJwt}`)
      .expect(200);
    const items = profRes.body.data.areaRanks.items as Array<{
      scope: string;
      rank: number;
      total: number;
      delta: number | null;
      caption: string;
    }>;
    expect(items.map((i) => i.scope)).toEqual(['city', 'state', 'country', 'distance_10k']);
    expect(items[0]).toMatchObject({
      scope: 'city',
      rank: 1,
      total: 2,
      delta: 1,
      caption: 'of 2 runners',
    });
    expect(items[3]).toMatchObject({
      scope: 'distance_10k',
      rank: 2,
      total: 2,
      delta: 0,
    });

    // Admin disables "state" and reorders "distance_10k" before "city" in config table -> no code change
    fakeDb.state.areaScopes = [
      { scope: 'distance_10k', label: 'Best 10K', display_order: 1, enabled: true },
      { scope: 'city', label: 'Metro', display_order: 2, enabled: true },
      { scope: 'state', label: 'State', display_order: 3, enabled: false },
      { scope: 'country', label: 'Country', display_order: 4, enabled: true },
    ];
    // Clear cache TTL
    const updatedProfile = await progressionService.getFullProfile('u_blr_a', 'run', t1);
    expect(updatedProfile.areaRanks.items.map((i) => i.scope)).toEqual([
      'distance_10k',
      'city',
      'country',
    ]);
    expect(updatedProfile.areaRanks.items[1].label).toBe('Metro');
  });

  it('handles tie-breaking, pagination, privacy, tiny scopes, unrated users, consent off, and blocked exclusion', async () => {
    const tEarly = new Date('2026-12-10T08:00:00Z');
    const tLate = new Date('2026-12-11T08:00:00Z');

    // u_tie_early & u_tie_late share elo=1500 -> earlier achieved wins rank 1; u_low=1400 -> rank 3
    // u_optout has consent=false -> hidden from city/state/country, still in global
    // u_blocked has blocked=true -> hidden everywhere
    // u_unrated has 0 verified runs -> rank null (unrated)
    const users = [
      {
        id: 'u_tie_late',
        name: 'LateTie',
        elo: 1500,
        at: tLate,
        runs: 2,
        consent: true,
        blocked: false,
        city: 'Bengaluru',
      },
      {
        id: 'u_tie_early',
        name: 'EarlyTie',
        elo: 1500,
        at: tEarly,
        runs: 2,
        consent: true,
        blocked: false,
        city: 'Bengaluru',
      },
      {
        id: 'u_low',
        name: 'Third',
        elo: 1400,
        at: tEarly,
        runs: 1,
        consent: true,
        blocked: false,
        city: 'Bengaluru',
      },
      {
        id: 'u_optout',
        name: 'SecretOptOut',
        elo: 1900,
        at: tEarly,
        runs: 5,
        consent: false,
        blocked: false,
        city: 'Bengaluru',
      },
      {
        id: 'u_blocked',
        name: 'Cheater',
        elo: 2200,
        at: tEarly,
        runs: 5,
        consent: true,
        blocked: true,
        city: 'Bengaluru',
      },
      {
        id: 'u_unrated',
        name: 'UnratedUser',
        elo: 1200,
        at: tEarly,
        runs: 0,
        consent: true,
        blocked: false,
        city: 'Mysuru',
      },
    ];

    for (const u of users) {
      fakeDb.state.userStats.set(u.id, {
        user_id: u.id,
        total_km: u.runs * 5,
        runs: u.runs,
        walks: 0,
        longest_run_m: u.runs > 0 ? 5000 : 0,
        best_km_s: null,
        best_km_activity_id: null,
        best_10k_s: null,
        best_10k_achieved_at: null,
        best_10k_activity_id: null,
        best_10k_walk_s: null,
        best_10k_walk_achieved_at: null,
        races_finished: 0,
        race_wins: 0,
      });
      fakeDb.state.ratings.set(`${u.id}:run`, {
        user_id: u.id,
        type: 'run',
        rating: u.elo,
        tier: 'specialist',
        achieved_at: u.at,
        updated_at: u.at,
      });
      fakeDb.state.userArea.set(u.id, {
        user_id: u.id,
        consent_enabled: u.consent,
        city: u.consent ? u.city : null,
        state: u.consent ? 'Karnataka' : null,
        country: u.consent ? 'IN' : null,
        display_name: u.name,
        avatar_url: null,
        area_updated_at: u.consent ? tEarly : null,
        updated_at: tEarly,
      });
      if (u.blocked) {
        fakeDb.state.levelsBlockCache.set(u.id, {
          user_id: u.id,
          blocked: true,
          blocked_until: null,
        });
      }
      await areaRanksService.syncUserRankings(u.id, u.at);
    }

    const blrJwt = await signJwt('u_tie_early', 'user');
    // Page 1 (limit 2) in city scope -> excludes u_optout, u_blocked, u_unrated
    const page1 = await request(app.getHttpServer())
      .get('/v1/leaderboard?mode=run&scope=city&limit=2')
      .set('Authorization', `Bearer ${blrJwt}`)
      .expect(200);
    expect(page1.body.data.me).toMatchObject({ rank: 1, total: 3, elo: 1500 });
    expect(page1.body.data.items).toHaveLength(2);
    expect(page1.body.data.items[0]).toMatchObject({
      rank: 1,
      userId: 'u_tie_early',
      displayName: 'EarlyTie',
      isMe: true,
    });
    expect(page1.body.data.items[1]).toMatchObject({
      rank: 2,
      userId: 'u_tie_late',
      displayName: 'LateTie',
      isMe: false,
    });
    expect(page1.body.data.items[0]).not.toHaveProperty('email');
    expect(page1.body.data.items[0]).not.toHaveProperty('city');
    expect(page1.body.data.nextCursor).toBeTruthy();

    // Page 2 using cursor
    const page2 = await request(app.getHttpServer())
      .get(`/v1/leaderboard?mode=run&scope=city&limit=2&cursor=${page1.body.data.nextCursor}`)
      .set('Authorization', `Bearer ${blrJwt}`)
      .expect(200);
    expect(page2.body.data.items).toHaveLength(1);
    expect(page2.body.data.items[0]).toMatchObject({
      rank: 3,
      userId: 'u_low',
      displayName: 'Third',
    });
    expect(page2.body.data.nextCursor).toBeNull();

    // Unrated user gets rank=null & caption "Unrated" in tiny/empty scope
    const unratedJwt = await signJwt('u_unrated', 'user');
    const unratedProf = await request(app.getHttpServer())
      .get('/v1/profile/me')
      .set('Authorization', `Bearer ${unratedJwt}`)
      .expect(200);
    expect(unratedProf.body.data.areaRanks.items[0]).toMatchObject({
      scope: 'city',
      rank: null,
      total: 0,
      caption: 'Unrated',
    });

    // Opted-out user sees empty areaRanks and empty city leaderboard
    const optOutJwt = await signJwt('u_optout', 'user');
    const optOutCity = await request(app.getHttpServer())
      .get('/v1/leaderboard?mode=run&scope=city')
      .set('Authorization', `Bearer ${optOutJwt}`)
      .expect(200);
    expect(optOutCity.body.data.items).toEqual([]);
    expect(optOutCity.body.data.me.rank).toBeNull();
  });

  it('keeps race-only users (0 verified solo runs, races_finished > 0, rating present) on the run leaderboard', async () => {
    const tNow = new Date('2026-12-20T06:00:00.000Z');
    fakeDb.state.userStats.set('u_race_only', {
      user_id: 'u_race_only',
      total_km: 0,
      runs: 0,
      walks: 0,
      longest_run_m: 0,
      best_km_s: null,
      best_km_activity_id: null,
      best_10k_s: null,
      best_10k_achieved_at: null,
      best_10k_activity_id: null,
      best_10k_walk_s: null,
      best_10k_walk_achieved_at: null,
      races_finished: 1,
      race_wins: 1,
    });
    fakeDb.state.ratings.set('u_race_only:run', {
      user_id: 'u_race_only',
      type: 'run',
      rating: 1216,
      tier: 'specialist',
      achieved_at: tNow,
      updated_at: tNow,
    });

    await areaRanksService.syncUserRankings('u_race_only', tNow);

    const jwt = await signJwt('u_race_only', 'user');
    const lb = await request(app.getHttpServer())
      .get('/v1/leaderboard?mode=run&scope=global')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(200);
    expect(lb.body.data.items.some((i: { userId: string }) => i.userId === 'u_race_only')).toBe(
      true,
    );
  });
});
