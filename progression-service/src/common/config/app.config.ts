import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const REQUIRED_VARS = [
  'DATABASE_URL',
  'RABBITMQ_URL',
  'IDENTITY_JWKS_URL',
  'INTERNAL_API_TOKEN',
  'CONFIG_SERVICE_URL',
  'VERIFICATION_SERVICE_URL',
  'WALLET_SERVICE_URL',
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
  ['HTTP_CLIENT_TIMEOUT_MS', 5000, 100, 60000],
  ['SKIP_RECOVERY_AGE_MS', 120000, 1000, 3600000],
];

export function validateEnv(config: Record<string, unknown>): Record<string, unknown> {
  const nodeEnv = String(config.NODE_ENV ?? 'development');

  for (const key of REQUIRED_VARS) {
    const val = config[key];
    if (typeof val !== 'string' || val.trim().length === 0) {
      throw new Error(`Missing required env var: ${key}`);
    }
  }

  if (nodeEnv === 'production') {
    const token = String(config.INTERNAL_API_TOKEN).trim();
    const jwks = String(config.IDENTITY_JWKS_URL).trim();
    if (!jwks.startsWith('http://') && !jwks.startsWith('https://')) {
      throw new Error('IDENTITY_JWKS_URL must be a valid HTTP(S) URL in production.');
    }
    if (token.startsWith('change-me') || token.length < 16) {
      throw new Error('INTERNAL_API_TOKEN must be a strong non-default secret in production.');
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

  get configFallbackPath(): string | undefined {
    const val = this.config.get<string>('CONFIG_FALLBACK_PATH');
    return val && val.trim().length > 0 ? val.trim() : undefined;
  }

  get verificationServiceUrl(): string {
    return this.config.getOrThrow<string>('VERIFICATION_SERVICE_URL').replace(/\/+$/, '');
  }

  get walletServiceUrl(): string {
    return this.config.getOrThrow<string>('WALLET_SERVICE_URL').replace(/\/+$/, '');
  }

  get httpClientTimeoutMs(): number {
    return Number(this.config.get<string>('HTTP_CLIENT_TIMEOUT_MS', '5000'));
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
