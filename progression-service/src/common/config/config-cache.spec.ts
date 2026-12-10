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
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
        IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
        INTERNAL_API_TOKEN: 'change-me-weak',
        CONFIG_SERVICE_URL: 'http://localhost:3007',
        VERIFICATION_SERVICE_URL: 'http://localhost:3003',
        WALLET_SERVICE_URL: 'http://localhost:3004',
      }),
    ).toThrow('INTERNAL_API_TOKEN');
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
});
