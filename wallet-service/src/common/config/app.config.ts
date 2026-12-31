import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const REQUIRED_VARS = [
  'DATABASE_URL',
  'RABBITMQ_URL',
  'IDENTITY_JWKS_URL',
  'INTERNAL_API_TOKEN',
] as const;

const NUMERIC_BOUNDS: Array<[string, number, number, number]> = [
  ['PORT', 3004, 1, 65535],
  ['DB_POOL_MAX', 20, 1, 200],
  ['CONSUMER_PREFETCH', 10, 1, 500],
  ['OUTBOX_POLL_INTERVAL_MS', 1000, 50, 60000],
  ['OUTBOX_BATCH_SIZE', 50, 1, 500],
  ['MERGE_BATCH_SIZE', 100, 1, 5000],
  ['JWKS_COOLDOWN_MS', 30000, 1000, 300000],
  ['HOLD_EXPIRY_DAYS', 45, 1, 365],
  ['ADJUST_SUPPORT_MAX', 500, 1, 1000000],
];

const WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'guest',
  'wallet_pass',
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
    if (!jwks.startsWith('http://') && !jwks.startsWith('https://')) {
      throw new Error('IDENTITY_JWKS_URL must be a valid HTTP(S) URL in production.');
    }
    if (isWeakProdSecret(token, 16)) {
      throw new Error('INTERNAL_API_TOKEN must be a strong non-default secret in production.');
    }
    assertStrongUrlCreds(config.DATABASE_URL, 'DATABASE_URL');
    assertStrongUrlCreds(config.RABBITMQ_URL, 'RABBITMQ_URL', true);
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

  if (!config.COIN_CONFIG_PATH) {
    config.COIN_CONFIG_PATH = './config/coin-config.json';
  }
  if (!config.SHOP_CONFIG_PATH) {
    config.SHOP_CONFIG_PATH = './config/shop-config.json';
  }

  return config;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return Number(this.config.get<string>('PORT', '3004'));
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

  get coinConfigPath(): string {
    return this.config.get<string>('COIN_CONFIG_PATH', './config/coin-config.json');
  }

  get shopConfigPath(): string {
    return this.config.get<string>('SHOP_CONFIG_PATH', './config/shop-config.json');
  }

  get holdExpiryDays(): number {
    return Number(this.config.get<string>('HOLD_EXPIRY_DAYS', '45'));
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

  get adjustSupportMax(): number {
    return Number(this.config.get<string>('ADJUST_SUPPORT_MAX', '500'));
  }
}
