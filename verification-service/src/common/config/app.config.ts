import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const REQUIRED_STRING_VARS = [
  'DATABASE_URL',
  'RABBITMQ_URL',
  'IDENTITY_JWKS_URL',
  'INTERNAL_API_TOKEN',
  'ACTIVITY_SERVICE_URL',
  'ACTIVITY_SERVICE_TOKEN',
] as const;

const NUMERIC_VAR_BOUNDS: Record<string, { defaultValue: number; min: number; max: number }> = {
  PORT: { defaultValue: 3003, min: 1, max: 65535 },
  DB_POOL_MAX: { defaultValue: 20, min: 1, max: 200 },
  JWKS_COOLDOWN_MS: { defaultValue: 30_000, min: 1_000, max: 600_000 },
  TRACK_FETCH_TIMEOUT_MS: { defaultValue: 5_000, min: 100, max: 120_000 },
  TRACK_FETCH_MAX_ATTEMPTS: { defaultValue: 5, min: 1, max: 20 },
  MAX_TRACK_UNCOMPRESSED_BYTES: { defaultValue: 20_971_520, min: 1024, max: 104_857_600 },
  CONSUMER_PREFETCH: { defaultValue: 10, min: 1, max: 1000 },
  APPEAL_WINDOW_DAYS: { defaultValue: 14, min: 1, max: 365 },
  OUTBOX_POLL_INTERVAL_MS: { defaultValue: 1_000, min: 50, max: 60_000 },
  OUTBOX_BATCH_SIZE: { defaultValue: 50, min: 1, max: 500 },
  MERGE_BATCH_SIZE: { defaultValue: 100, min: 1, max: 10_000 },
};

const WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'minioadmin',
  'guest',
  'verification_pass',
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

/**
 * Validates required environment variables and numeric bounds at startup (fail fast).
 */
export function validateEnv(env: Record<string, unknown>): Record<string, unknown> {
  const errors: string[] = [];

  for (const key of REQUIRED_STRING_VARS) {
    const raw = env[key];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      errors.push(`Missing required env var: ${key}`);
    }
  }

  for (const [key, bounds] of Object.entries(NUMERIC_VAR_BOUNDS)) {
    const raw = env[key];
    if (raw === undefined || raw === null || raw === '') {
      continue;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < bounds.min || parsed > bounds.max) {
      errors.push(
        `Invalid numeric env var ${key}=${String(raw)} (expected ${bounds.min}..${bounds.max})`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(`Environment validation failed:\n - ${errors.join('\n - ')}`);
  }

  if (String(env['NODE_ENV'] ?? 'development') === 'production') {
    assertStrongUrlCreds(env['DATABASE_URL'], 'DATABASE_URL');
    assertStrongUrlCreds(env['RABBITMQ_URL'], 'RABBITMQ_URL', true);
    const jwks = String(env['IDENTITY_JWKS_URL']).trim();
    if (!jwks.startsWith('http://') && !jwks.startsWith('https://')) {
      throw new Error('IDENTITY_JWKS_URL must be a valid HTTP(S) URL in production.');
    }
    if (isWeakProdSecret(env['INTERNAL_API_TOKEN'], 16)) {
      throw new Error('INTERNAL_API_TOKEN must be a strong non-default secret in production.');
    }
    if (isWeakProdSecret(env['ACTIVITY_SERVICE_TOKEN'], 16)) {
      throw new Error('ACTIVITY_SERVICE_TOKEN must be a strong non-default secret in production.');
    }
  }

  const rawRetry = env['RETRY_DELAYS_MS'];
  if (typeof rawRetry === 'string' && rawRetry.trim().length > 0) {
    const parts = rawRetry.split(',').map((s) => Number(s.trim()));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) {
      throw new Error(
        `Invalid RETRY_DELAYS_MS="${rawRetry}" (expected comma-separated non-negative numbers)`,
      );
    }
  }

  return env;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return this.num('PORT', 3003);
  }

  get nodeEnv(): string {
    return this.config.get<string>('NODE_ENV', 'development');
  }

  get logLevel(): string {
    return this.config.get<string>('LOG_LEVEL', 'info');
  }

  get databaseUrl(): string {
    return this.required('DATABASE_URL');
  }

  get dbPoolMax(): number {
    return this.num('DB_POOL_MAX', 20);
  }

  get rabbitmqUrl(): string {
    return this.required('RABBITMQ_URL');
  }

  get identityJwksUrl(): string {
    return this.required('IDENTITY_JWKS_URL');
  }

  get jwksCooldownMs(): number {
    return this.num('JWKS_COOLDOWN_MS', 30_000);
  }

  get internalApiToken(): string {
    return this.required('INTERNAL_API_TOKEN');
  }

  get activityServiceUrl(): string {
    return this.required('ACTIVITY_SERVICE_URL');
  }

  get activityServiceToken(): string {
    return this.required('ACTIVITY_SERVICE_TOKEN');
  }

  get trackFetchTimeoutMs(): number {
    return this.num('TRACK_FETCH_TIMEOUT_MS', 5_000);
  }

  get trackFetchMaxAttempts(): number {
    return this.num('TRACK_FETCH_MAX_ATTEMPTS', 5);
  }

  get maxTrackUncompressedBytes(): number {
    return this.num('MAX_TRACK_UNCOMPRESSED_BYTES', 20_971_520);
  }

  get riskConfigPath(): string {
    return this.config.get<string>('RISK_CONFIG_PATH', './config/risk-config.json');
  }

  get consumerPrefetch(): number {
    return this.num('CONSUMER_PREFETCH', 10);
  }

  get appealWindowDays(): number {
    return this.num('APPEAL_WINDOW_DAYS', 14);
  }

  get outboxPollIntervalMs(): number {
    return this.num('OUTBOX_POLL_INTERVAL_MS', 1_000);
  }

  get outboxBatchSize(): number {
    return this.num('OUTBOX_BATCH_SIZE', 50);
  }

  get mergeBatchSize(): number {
    return this.num('MERGE_BATCH_SIZE', 100);
  }

  get retryDelaysMs(): number[] {
    const raw = this.config.get<string>('RETRY_DELAYS_MS');
    const defaults = [1000, 2000, 5000, 15000, 30000];
    if (!raw || raw.trim().length === 0) {
      return defaults;
    }
    const parsed = raw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
    return parsed.length > 0 ? parsed : defaults;
  }

  private num(key: string, fallback: number): number {
    const raw = this.config.get<string | number>(key);
    if (raw === undefined || raw === null || raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  private required(key: string): string {
    const value = this.config.get<string>(key);
    if (!value) throw new Error(`Missing required env var: ${key}`);
    return value;
  }
}
