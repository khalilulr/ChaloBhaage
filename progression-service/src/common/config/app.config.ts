import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const REQUIRED_VARS = [
  'DATABASE_URL',
  'RABBITMQ_URL',
  'IDENTITY_JWKS_URL',
  'INTERNAL_API_TOKEN',
  'CONFIG_SERVICE_URL',
] as const;

const NUMERIC_BOUNDS: Array<[string, number, number, number]> = [
  ['PORT', 3005, 1, 65535],
  ['DB_POOL_MAX', 20, 1, 200],
  ['CONSUMER_PREFETCH', 10, 1, 500],
  ['OUTBOX_POLL_INTERVAL_MS', 1000, 50, 60000],
  ['OUTBOX_BATCH_SIZE', 50, 1, 500],
  ['MERGE_BATCH_SIZE', 100, 1, 5000],
  ['JWKS_COOLDOWN_MS', 30000, 1000, 300000],
  ['CONFIG_TIMEOUT_MS', 5000, 100, 60000],
  ['CONFIG_RETRY_INTERVAL_MS', 5000, 100, 300000],
  ['HTTP_CLIENT_TIMEOUT_MS', 5000, 100, 60000],
  ['SKIP_RECOVERY_AGE_MS', 120000, 1000, 3600000],
];

function hasNonEmpty(config: Record<string, unknown>, key: string): boolean {
  const val = config[key];
  return typeof val === 'string' && val.trim().length > 0;
}

const WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'guest',
  'progression_pass',
]);

function isWeakProdSecret(raw: unknown, minLen = 16): boolean {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const lower = s.toLowerCase();
  if (s.length < minLen || WEAK_SECRETS.has(lower)) return true;
  return (
    lower.startsWith('dev-') ||
    lower.startsWith('change-me') ||
    lower.startsWith('replace-with') ||
    lower.startsWith('placeholder')
  );
}

function assertStrongUrlCreds(rawUrl: unknown, name: string, rejectGuest = false): void {
  const val = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!val) throw new Error(`Missing required env var: ${name}`);
  let parsed: URL;
  try {
    parsed = new URL(val);
  } catch {
    throw new Error(`Invalid URL: ${name}`);
  }
  const pass = parsed.password ? decodeURIComponent(parsed.password) : '';
  if (isWeakProdSecret(pass, 12)) {
    throw new Error(`${name} must use a strong non-default password in production.`);
  }
  if (rejectGuest && parsed.username === 'guest' && pass === 'guest') {
    throw new Error(`${name} must not use guest/guest credentials in production.`);
  }
}

export function validateEnv(config: Record<string, unknown>): Record<string, unknown> {
  const nodeEnv = String(config.NODE_ENV ?? 'development');

  for (const key of REQUIRED_VARS) {
    if (!hasNonEmpty(config, key)) {
      throw new Error(`Missing required env var: ${key}`);
    }
  }

  if (
    !hasNonEmpty(config, 'VERIFICATION_URL') &&
    !hasNonEmpty(config, 'VERIFICATION_SERVICE_URL')
  ) {
    throw new Error('Missing required env var: VERIFICATION_URL (or VERIFICATION_SERVICE_URL)');
  }

  if (!hasNonEmpty(config, 'WALLET_URL') && !hasNonEmpty(config, 'WALLET_SERVICE_URL')) {
    throw new Error('Missing required env var: WALLET_URL (or WALLET_SERVICE_URL)');
  }

  if (nodeEnv === 'production') {
    const token = String(config.INTERNAL_API_TOKEN).trim();
    const jwks = String(config.IDENTITY_JWKS_URL).trim();
    if (!jwks.startsWith('http://') && !jwks.startsWith('https://')) {
      throw new Error('IDENTITY_JWKS_URL must be a valid HTTP(S) URL in production.');
    }
    if (isWeakProdSecret(token, 16)) {
      throw new Error('INTERNAL_API_TOKEN must be a strong non-default secret in production.');
    }
    assertStrongUrlCreds(config.DATABASE_URL, 'DATABASE_URL');
    assertStrongUrlCreds(config.RABBITMQ_URL, 'RABBITMQ_URL', true);
    if (hasNonEmpty(config, 'REDIS_URL')) {
      assertStrongUrlCreds(config.REDIS_URL, 'REDIS_URL');
    }
  }

  for (const [key, fallback, min, max] of NUMERIC_BOUNDS) {
    const raw = config[key];
    if (raw === undefined || raw === '') {
      config[key] = String(fallback);
      continue;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(`Invalid numeric env var ${key}: expected integer in [${min}, ${max}]`);
    }
  }

  if (!config.CONFIG_SNAPSHOT_PATH) {
    config.CONFIG_SNAPSHOT_PATH = '/internal/config/snapshot';
  }

  return config;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return Number(this.config.get<string>('PORT', '3005'));
  }

  get nodeEnv(): string {
    return this.config.get<string>('NODE_ENV', 'development');
  }

  get logLevel(): string {
    return this.config.get<string>('LOG_LEVEL', 'info');
  }

  get databaseUrl(): string {
    return this.config.getOrThrow<string>('DATABASE_URL');
  }

  get dbPoolMax(): number {
    return Number(this.config.get<string>('DB_POOL_MAX', '20'));
  }

  get rabbitmqUrl(): string {
    return this.config.getOrThrow<string>('RABBITMQ_URL');
  }

  get identityJwksUrl(): string {
    return this.config.getOrThrow<string>('IDENTITY_JWKS_URL');
  }

  get jwksCooldownMs(): number {
    return Number(this.config.get<string>('JWKS_COOLDOWN_MS', '30000'));
  }

  get internalApiToken(): string {
    return this.config.getOrThrow<string>('INTERNAL_API_TOKEN');
  }

  get configServiceUrl(): string {
    return this.config.getOrThrow<string>('CONFIG_SERVICE_URL').replace(/\/+$/, '');
  }

  get configServiceToken(): string {
    return this.config.get<string>('CONFIG_SERVICE_TOKEN') || this.internalApiToken;
  }

  get configSnapshotPath(): string {
    return this.config.get<string>('CONFIG_SNAPSHOT_PATH', '/internal/config/snapshot');
  }

  get configTimeoutMs(): number {
    return Number(this.config.get<string>('CONFIG_TIMEOUT_MS', '5000'));
  }

  get configRetryIntervalMs(): number {
    return Number(this.config.get<string>('CONFIG_RETRY_INTERVAL_MS', '5000'));
  }

  get configFallbackPath(): string | undefined {
    const val = this.config.get<string>('CONFIG_FALLBACK_PATH');
    if (val === undefined) {
      return './config/progression-config.json';
    }
    return val.trim().length > 0 ? val.trim() : undefined;
  }

  get verificationServiceUrl(): string {
    const url =
      this.config.get<string>('VERIFICATION_URL') ||
      this.config.get<string>('VERIFICATION_SERVICE_URL');
    if (!url || url.trim().length === 0) {
      throw new Error('Missing required env var: VERIFICATION_URL');
    }
    return url.trim().replace(/\/+$/, '');
  }

  get verificationToken(): string {
    return this.config.get<string>('VERIFICATION_TOKEN') || this.internalApiToken;
  }

  get walletServiceUrl(): string {
    const url =
      this.config.get<string>('WALLET_URL') || this.config.get<string>('WALLET_SERVICE_URL');
    if (!url || url.trim().length === 0) {
      throw new Error('Missing required env var: WALLET_URL');
    }
    return url.trim().replace(/\/+$/, '');
  }

  get walletToken(): string {
    return this.config.get<string>('WALLET_TOKEN') || this.internalApiToken;
  }

  get httpClientTimeoutMs(): number {
    return Number(this.config.get<string>('HTTP_CLIENT_TIMEOUT_MS', '5000'));
  }

  get identityUrl(): string | null {
    const explicit = this.config.get<string>('IDENTITY_URL')?.trim();
    if (explicit) {
      return explicit.replace(/\/+$/, '');
    }
    try {
      const parsed = new URL(this.identityJwksUrl);
      return parsed.origin;
    } catch {
      return null;
    }
  }

  get identityInternalToken(): string {
    return this.config.get<string>('IDENTITY_INTERNAL_TOKEN') || this.internalApiToken;
  }

  get rankCacheTtlMs(): number {
    const parsed = Number(this.config.get<string>('RANK_CACHE_TTL_MS', '30000'));
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30000;
  }

  get consumerPrefetch(): number {
    return Number(this.config.get<string>('CONSUMER_PREFETCH', '10'));
  }

  get outboxPollIntervalMs(): number {
    return Number(this.config.get<string>('OUTBOX_POLL_INTERVAL_MS', '1000'));
  }

  get outboxBatchSize(): number {
    return Number(this.config.get<string>('OUTBOX_BATCH_SIZE', '50'));
  }

  get mergeBatchSize(): number {
    return Number(this.config.get<string>('MERGE_BATCH_SIZE', '100'));
  }

  get skipRecoveryAgeMs(): number {
    return Number(this.config.get<string>('SKIP_RECOVERY_AGE_MS', '120000'));
  }

  get retryDelaysMs(): number[] {
    const raw = this.config.get<string>('RETRY_DELAYS_MS');
    if (!raw || raw.trim().length === 0) {
      return [1_000, 5_000, 15_000, 60_000, 60_000];
    }
    const parsed = raw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    return parsed.length > 0 ? parsed : [1_000, 5_000, 15_000, 60_000, 60_000];
  }
}
