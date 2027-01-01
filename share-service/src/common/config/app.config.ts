import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const REQUIRED_VARS = [
  'DATABASE_URL',
  'RABBITMQ_URL',
  'IDENTITY_JWKS_URL',
  'INTERNAL_API_TOKEN',
  'ACTIVITY_URL',
  'ROOM_URL',
] as const;

const NUMERIC_BOUNDS: Array<[string, number, number, number]> = [
  ['PORT', 3007, 1, 65535],
  ['DB_POOL_MAX', 20, 1, 200],
  ['CONSUMER_PREFETCH', 10, 1, 500],
  ['OUTBOX_POLL_INTERVAL_MS', 1000, 50, 60000],
  ['OUTBOX_BATCH_SIZE', 50, 1, 500],
  ['PURGE_BATCH_SIZE', 100, 1, 5000],
  ['JWKS_COOLDOWN_MS', 30000, 1000, 300000],
  ['UPSTREAM_TIMEOUT_MS', 5000, 500, 30000],
  ['S3_TIMEOUT_MS', 5000, 500, 30000],
  ['CREATE_RATE_LIMIT_MAX', 20, 1, 1000],
  ['CREATE_RATE_LIMIT_WINDOW_MS', 60000, 1000, 3600000],
  ['PUBLIC_RATE_LIMIT_MAX', 120, 1, 10000],
  ['PUBLIC_RATE_LIMIT_WINDOW_MS', 60000, 1000, 3600000],
  ['EXPIRY_JOB_INTERVAL_MS', 300000, 1000, 86400000],
];

const WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'minioadmin',
  'guest',
  'share_pass',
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
    const val = config[key];
    if (typeof val !== 'string' || val.trim().length === 0) {
      throw new Error(`Missing required env var: ${key}`);
    }
  }

  if (nodeEnv === 'production') {
    const token = String(config.INTERNAL_API_TOKEN).trim();
    const jwks = String(config.IDENTITY_JWKS_URL).trim();
    const publicBase = String(config.PUBLIC_BASE_URL ?? '').trim();
    const activityUrl = String(config.ACTIVITY_URL).trim();
    const roomUrl = String(config.ROOM_URL).trim();
    const walletUrl = String(config.WALLET_URL ?? '').trim();

    for (const [name, url] of [
      ['IDENTITY_JWKS_URL', jwks],
      ['PUBLIC_BASE_URL', publicBase],
      ['ACTIVITY_URL', activityUrl],
      ['ROOM_URL', roomUrl],
      ...(walletUrl ? [['WALLET_URL', walletUrl] as const] : []),
    ]) {
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        throw new Error(`${name} must be a valid HTTP(S) URL in production.`);
      }
    }

    if (isWeakProdSecret(token, 16)) {
      throw new Error('INTERNAL_API_TOKEN must be a strong non-default secret in production.');
    }

    assertStrongUrlCreds(config.DATABASE_URL, 'DATABASE_URL');
    assertStrongUrlCreds(config.RABBITMQ_URL, 'RABBITMQ_URL', true);

    for (const s3Key of ['S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const) {
      const val = config[s3Key];
      if (typeof val !== 'string' || val.trim().length === 0) {
        throw new Error(`Missing required env var in production: ${s3Key}`);
      }
    }
    if (isWeakProdSecret(config.S3_ACCESS_KEY, 8) || isWeakProdSecret(config.S3_SECRET_KEY, 12)) {
      throw new Error('S3_ACCESS_KEY and S3_SECRET_KEY must not use dev defaults in production.');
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

  if (!config.PUBLIC_BASE_URL || String(config.PUBLIC_BASE_URL).trim().length === 0) {
    config.PUBLIC_BASE_URL = 'http://localhost:3007';
  }
  if (!config.WALLET_URL || String(config.WALLET_URL).trim().length === 0) {
    config.WALLET_URL = 'http://wallet-service:3004';
  }
  if (!config.S3_BUCKET || String(config.S3_BUCKET).trim().length === 0) {
    config.S3_BUCKET = 'chalobhaage-cards';
  }
  if (!config.S3_REGION || String(config.S3_REGION).trim().length === 0) {
    config.S3_REGION = 'us-east-1';
  }

  return config;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return Number(this.config.get<string>('PORT', '3007'));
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

  get activityUrl(): string {
    return this.config.getOrThrow<string>('ACTIVITY_URL').replace(/\/+$/, '');
  }

  get roomUrl(): string {
    return this.config.getOrThrow<string>('ROOM_URL').replace(/\/+$/, '');
  }

  get walletUrl(): string {
    return this.config.get<string>('WALLET_URL', 'http://wallet-service:3004').replace(/\/+$/, '');
  }

  get walletInternalToken(): string {
    const specific = this.config.get<string>('WALLET_INTERNAL_TOKEN');
    return specific && specific.trim().length > 0 ? specific.trim() : this.internalApiToken;
  }

  get publicBaseUrl(): string {
    return this.config.get<string>('PUBLIC_BASE_URL', 'http://localhost:3007').replace(/\/+$/, '');
  }

  get upstreamTimeoutMs(): number {
    return Number(this.config.get<string>('UPSTREAM_TIMEOUT_MS', '5000'));
  }

  get s3Endpoint(): string | undefined {
    const val = this.config.get<string>('S3_ENDPOINT');
    return val && val.trim().length > 0 ? val.trim() : undefined;
  }

  get s3Region(): string {
    return this.config.get<string>('S3_REGION', 'us-east-1');
  }

  get s3Bucket(): string {
    return this.config.get<string>('S3_BUCKET', 'chalobhaage-cards');
  }

  get s3AccessKey(): string {
    return this.config.get<string>('S3_ACCESS_KEY', 'minioadmin');
  }

  get s3SecretKey(): string {
    return this.config.get<string>('S3_SECRET_KEY', 'minioadmin');
  }

  get s3TimeoutMs(): number {
    return Number(this.config.get<string>('S3_TIMEOUT_MS', '5000'));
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

  get purgeBatchSize(): number {
    return Number(this.config.get<string>('PURGE_BATCH_SIZE', '100'));
  }

  get createRateLimitMax(): number {
    return Number(this.config.get<string>('CREATE_RATE_LIMIT_MAX', '20'));
  }

  get createRateLimitWindowMs(): number {
    return Number(this.config.get<string>('CREATE_RATE_LIMIT_WINDOW_MS', '60000'));
  }

  get publicRateLimitMax(): number {
    return Number(this.config.get<string>('PUBLIC_RATE_LIMIT_MAX', '120'));
  }

  get publicRateLimitWindowMs(): number {
    return Number(this.config.get<string>('PUBLIC_RATE_LIMIT_WINDOW_MS', '60000'));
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
