import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { AppConfig, validateEnv } from './app.config';
import { ConfigCacheService, validateProgressionConfig } from './config-cache.service';
import { ProgressionConfig } from './progression-config.types';

function loadSampleConfig(): ProgressionConfig {
  const filePath = path.resolve(__dirname, '../../../config/progression-config.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProgressionConfig;
}

function makeAppConfig(configServiceUrl: string, extra: Record<string, string> = {}): AppConfig {
  const env = validateEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'test-internal-token-1234',
    CONFIG_SERVICE_URL: configServiceUrl,
    VERIFICATION_SERVICE_URL: 'http://localhost:3003',
    WALLET_SERVICE_URL: 'http://localhost:3004',
    ...extra,
  });
  return new AppConfig(new ConfigService(env));
}

describe('validateEnv & ConfigCacheService', () => {
  it('validates required env vars and rejects weak production secrets', () => {
    expect(() => validateEnv({})).toThrow('Missing required env var');
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:strong-db-password-1234@localhost:5432/db',
        RABBITMQ_URL: 'amqp://user:strong-rmq-password-1234@localhost:5672',
        IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
        INTERNAL_API_TOKEN: 'change-me-weak',
        CONFIG_SERVICE_URL: 'http://localhost:3007',
        VERIFICATION_SERVICE_URL: 'http://localhost:3003',
        WALLET_SERVICE_URL: 'http://localhost:3004',
      }),
    ).toThrow('INTERNAL_API_TOKEN');
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:weak@localhost:5432/db',
        RABBITMQ_URL: 'amqp://user:strong-rmq-password-1234@localhost:5672',
        IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
        INTERNAL_API_TOKEN: 'strong-internal-secret-123456',
        CONFIG_SERVICE_URL: 'http://localhost:3007',
        VERIFICATION_SERVICE_URL: 'http://localhost:3003',
        WALLET_SERVICE_URL: 'http://localhost:3004',
      }),
    ).toThrow('DATABASE_URL');
  });

  it('rejects duplicate levels and invalid walk_tier_cap in config', () => {
    const sample = loadSampleConfig();
    const dup = { ...sample, levels: [sample.levels[0], sample.levels[0]] };
    expect(() => validateProgressionConfig(dup)).toThrow('duplicate level');

    const badCap = { ...sample, walk_tier_cap: 'nonexistent_tier' };
    expect(() => validateProgressionConfig(badCap)).toThrow('walk_tier_cap');
  });

  it('fetches config at startup, refreshes on config.published, and keeps last good snapshot on failure', async () => {
    const sample = loadSampleConfig();
    let mode: 'v1' | 'v2' | 'error' | 'invalid' = 'v1';
    let lastTokenHeader: string | undefined;

    const server = http.createServer((req, res) => {
      lastTokenHeader = req.headers['x-internal-token'] as string | undefined;
      if (req.url === '/internal/config/snapshot') {
        if (mode === 'error') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unavailable' }));
          return;
        }
        if (mode === 'invalid') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ version: 'bad' }));
          return;
        }
        const snapshot =
          mode === 'v1'
            ? { data: sample, error: null }
            : { ...sample, version: 2, coin_skip_ceiling: 8 };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(snapshot));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const appConfig = makeAppConfig(baseUrl);
      const cache = new ConfigCacheService(appConfig);
      await cache.onModuleInit();

      expect(lastTokenHeader).toBe('test-internal-token-1234');
      expect(cache.getSnapshot().version).toBe(1);
      expect(cache.getLevel(1)?.coin_reward).toBe(sample.levels[0].coin_reward);

      // Failed refresh keeps last good snapshot (v1)
      mode = 'error';
      const updatedOnError = await cache.handleConfigPublished(2);
      expect(updatedOnError).toBe(false);
      expect(cache.getSnapshot().version).toBe(1);

      // Invalid schema keeps last good snapshot (v1)
      mode = 'invalid';
      const updatedOnInvalid = await cache.handleConfigPublished(2);
      expect(updatedOnInvalid).toBe(false);
      expect(cache.getSnapshot().version).toBe(1);

      // Valid v2 updates active snapshot
      mode = 'v2';
      const updatedToV2 = await cache.handleConfigPublished(2);
      expect(updatedToV2).toBe(true);
      expect(cache.getSnapshot().version).toBe(2);
      expect(cache.getSnapshot().coin_skip_ceiling).toBe(8);

      // Stale/reordered config.published with older version is ignored
      mode = 'v1';
      const stale = await cache.handleConfigPublished(1);
      expect(stale).toBe(false);
      expect(cache.getSnapshot().version).toBe(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps the last good snapshot when config-service is unreachable', async () => {
    const sample = loadSampleConfig();
    const server = http.createServer((req, res) => {
      if (req.url === '/internal/config/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: sample, error: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const cache = new ConfigCacheService(makeAppConfig(`http://127.0.0.1:${addr.port}`));
    await cache.onModuleInit();
    expect(cache.getSnapshot().version).toBe(1);

    // Shut down config-service so it is completely unreachable (connection refused)
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const refreshed = await cache.handleConfigPublished(2);
    expect(refreshed).toBe(false);
    expect(cache.getSnapshot().version).toBe(1);
    expect(cache.getLevel(1)?.target.distance_m).toBe(sample.levels[0].target.distance_m);
  });

  it('starts with fallback snapshot and retries in background when config-service is unreachable at startup', async () => {
    const sample = loadSampleConfig();
    let available = false;

    const server = http.createServer((req, res) => {
      if (!available) {
        res.writeHead(503);
        res.end();
        return;
      }
      if (req.url === '/internal/config/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ...sample, version: 4 }, error: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const appConfig = makeAppConfig(`http://127.0.0.1:${addr.port}`, {
      CONFIG_RETRY_INTERVAL_MS: '100',
      CONFIG_TIMEOUT_MS: '500',
      CONFIG_FALLBACK_PATH: path.resolve(__dirname, '../../../config/progression-config.json'),
    });
    const cache = new ConfigCacheService(appConfig);

    try {
      await cache.onModuleInit();
      expect(cache.hasSnapshot()).toBe(true);
      expect(cache.isSyncedFromRemote()).toBe(false);
      expect(cache.getSnapshot().version).toBe(1);

      available = true;
      await new Promise((r) => setTimeout(r, 250));
      expect(cache.isSyncedFromRemote()).toBe(true);
      expect(cache.getSnapshot().version).toBe(4);
    } finally {
      cache.onModuleDestroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('parses real config-service version 1 snapshot (14 levels, 6 rank_tiers), GET /internal/config/version, and config.published refresh', async () => {
    const levelSpecs = [
      { distance_m: 1000, max_time_s: 600, coin_reward: 50, skip_cost: 100 },
      { distance_m: 1500, max_time_s: 840, coin_reward: 65, skip_cost: 125 },
      { distance_m: 2000, max_time_s: 1080, coin_reward: 80, skip_cost: 150 },
      { distance_m: 2500, max_time_s: 1320, coin_reward: 95, skip_cost: 175 },
      { distance_m: 3000, max_time_s: 1560, coin_reward: 110, skip_cost: 200 },
      { distance_m: 3500, max_time_s: 1800, coin_reward: 125, skip_cost: 225 },
      { distance_m: 4000, max_time_s: 2040, coin_reward: 140, skip_cost: 250 },
      { distance_m: 5000, max_time_s: 2520, coin_reward: 160, skip_cost: 280 },
      { distance_m: 6000, max_time_s: 3000, coin_reward: 180, skip_cost: 310 },
      { distance_m: 7000, max_time_s: 3480, coin_reward: 200, skip_cost: 340 },
      { distance_m: 8000, max_time_s: 3960, coin_reward: 225, skip_cost: null },
      { distance_m: 9000, max_time_s: 4440, coin_reward: 250, skip_cost: null },
      { distance_m: 9500, max_time_s: 4680, coin_reward: 280, skip_cost: null },
      { distance_m: 10000, max_time_s: 4920, coin_reward: 320, skip_cost: null },
    ];
    const realSnapshotBody = (version: number, coinSkipCeiling = 10) => ({
      data: {
        version,
        effective_at: '2026-12-12T00:00:00.000Z',
        snapshot: {
          levels: levelSpecs.map((spec, idx) => ({
            number: idx + 1,
            target: { distance_m: spec.distance_m, max_time_s: spec.max_time_s },
            coin_reward: spec.coin_reward,
            skip_cost: spec.skip_cost,
            skippable: idx + 1 <= coinSkipCeiling,
            premium_only: idx + 1 > 12,
          })),
          settings: {
            coin_skip_ceiling: coinSkipCeiling,
            premium_only_last_levels: 2,
            max_levels_per_skip: 1,
            suspicious_limit: 3,
            suspicious_block_days: 7,
            guest_expiry_days: 30,
            tie_window_m: 10,
            disconnect_hold_s: 30,
            walk_tier_cap: 'specialist',
            rating: {
              reference_pace_bands: [
                { up_to_m: 2000, pace_s_per_km: 330 },
                { up_to_m: 5000, pace_s_per_km: 360 },
                { up_to_m: 10000, pace_s_per_km: 390 },
                { up_to_m: 50000, pace_s_per_km: 420 },
              ],
              k: 32,
              alpha: 0.2,
              max_gain: 50,
              max_drop: 40,
              race_k: 48,
              start_rating: 1000,
            },
          },
          rank_tiers: [
            { key: 'newbie', min_rating: 0, min_levels_cleared: 0 },
            { key: 'pupil', min_rating: 800, min_levels_cleared: 2 },
            { key: 'specialist', min_rating: 1100, min_levels_cleared: 5 },
            { key: 'expert', min_rating: 1400, min_levels_cleared: 8 },
            { key: 'master', min_rating: 1700, min_levels_cleared: 12 },
            { key: 'grandmaster', min_rating: 2000, min_levels_cleared: 14 },
          ],
          badges: [
            { id: 'first_run', name: 'First Stride', rule: { type: 'runs_count_gte', value: 1 } },
            {
              id: 'five_k_finisher',
              name: '5K Finisher',
              rule: { type: 'single_run_distance_gte', value: 5000 },
            },
            { id: 'century_km', name: '100 km Club', rule: { type: 'total_km_gte', value: 100 } },
            {
              id: 'week_streak',
              name: '7-Day Streak',
              rule: { type: 'streak_days_gte', value: 7 },
            },
            {
              id: 'level_master',
              name: 'All Levels Cleared',
              rule: { type: 'levels_cleared_gte', value: 14 },
            },
            {
              id: 'first_race',
              name: 'First Race Finished',
              rule: { type: 'races_finished_gte', value: 1 },
            },
            { id: 'race_winner', name: 'Race Winner', rule: { type: 'race_wins_gte', value: 1 } },
          ],
          shop_items: [
            { id: 'streak_freeze', type: 'streak_freeze', name: 'Streak freeze', price: 100 },
          ],
        },
      },
      error: null,
    });

    let activeVersion = 1;
    let activeCeiling = 10;

    const server = http.createServer((req, res) => {
      if (req.url === '/internal/config/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(realSnapshotBody(activeVersion, activeCeiling)));
        return;
      }
      if (req.url === '/internal/config/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              version: activeVersion,
              effective_at: '2026-12-12T00:00:00.000Z',
              announced_at: '2026-12-12T00:00:00.000Z',
            },
            error: null,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const cache = new ConfigCacheService(makeAppConfig(`http://127.0.0.1:${addr.port}`));

    try {
      await cache.onModuleInit();

      const snap = cache.getSnapshot();
      expect(snap.version).toBe(1);
      expect(snap.coin_skip_ceiling).toBe(10);
      expect(snap.max_levels_per_skip).toBe(1);
      expect(snap.premium_only_last_levels).toBe(2);
      expect(snap.walk_tier_cap).toBe('specialist');
      expect(snap.levels).toHaveLength(14);
      expect(cache.getLevel(11)?.skip_cost).toBe(0);
      expect(cache.getLevel(13)?.premium_only).toBe(true);
      expect(snap.tiers).toHaveLength(6);
      expect(snap.tiers[5]).toEqual({
        name: 'grandmaster',
        min_rating: 2000,
        min_levels_cleared: 14,
      });
      expect(snap.rating.start_rating).toBe(1000);
      expect(snap.rating.reference_pace_bands?.run).toHaveLength(4);
      expect(snap.badges).toHaveLength(7);

      const remoteMeta = await cache.fetchRemoteVersion();
      expect(remoteMeta).toEqual({
        version: 1,
        effective_at: '2026-12-12T00:00:00.000Z',
        announced_at: '2026-12-12T00:00:00.000Z',
      });
      expect(await cache.syncIfRemoteVersionNewer()).toBe(false);

      // config.published version 2 refreshes snapshot
      activeVersion = 2;
      activeCeiling = 11;
      expect(await cache.handleConfigPublished(2)).toBe(true);
      expect(cache.getSnapshot().version).toBe(2);
      expect(cache.getSnapshot().coin_skip_ceiling).toBe(11);

      // syncIfRemoteVersionNewer detects version 3 via /internal/config/version
      activeVersion = 3;
      expect(await cache.syncIfRemoteVersionNewer()).toBe(true);
      expect(cache.getSnapshot().version).toBe(3);
    } finally {
      cache.onModuleDestroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
