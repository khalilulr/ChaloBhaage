import * as crypto from 'crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const VALID_NODE_ENVS = ['development', 'test', 'production'] as const;
const DEV_ADMIN_PUBLIC_KEY_SHA256 =
  '6079b0a39d839e84324238263ef903de2b11e963619f508e780018d5d27eff9c';

const WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'guest',
  'admin',
  'admin123!',
  'admin_pass',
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
 * Validates critical environment variables at startup.
 */
export function validateEnv(env: Record<string, unknown>): Record<string, unknown> {
  const nodeEnv = String(env['NODE_ENV'] ?? 'development');
  if (!VALID_NODE_ENVS.includes(nodeEnv as (typeof VALID_NODE_ENVS)[number])) {
    throw new Error(`Invalid NODE_ENV "${nodeEnv}". Must be development, test, or production.`);
  }

  const numericChecks: Array<[string, number, number]> = [
    ['PORT', 1, 65535],
    ['ADMIN_ACCESS_TOKEN_TTL_S', 60, 86400],
    ['ADMIN_REFRESH_TOKEN_TTL_DAYS', 1, 365],
    ['DOWNSTREAM_TIMEOUT_MS', 50, 120000],
    ['ARGON2_MEMORY_KIB', 1024, 1048576],
    ['ARGON2_TIME_COST', 1, 20],
    ['ARGON2_PARALLELISM', 1, 16],
    ['OUTBOX_POLL_INTERVAL_MS', 50, 60000],
    ['OUTBOX_BATCH_SIZE', 1, 500],
    ['SUPPORT_MAX_COIN_ADJUST', 1, 1_000_000],
    ['MAX_TRACK_DOWNLOAD_BYTES', 1024, 52_428_800],
    ['MAX_TRACK_UNCOMPRESSED_BYTES', 1024, 104_857_600],
  ];

  for (const [key, min, max] of numericChecks) {
    const raw = env[key];
    if (raw === undefined || raw === '') continue;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < min || num > max) {
      throw new Error(
        `Invalid ${key}="${String(raw)}": expected number between ${min} and ${max}.`,
      );
    }
  }

  if (nodeEnv === 'production') {
    const requiredProd = [
      'DATABASE_URL',
      'RABBITMQ_URL',
      'ADMIN_JWT_PRIVATE_KEY',
      'ADMIN_JWT_PUBLIC_KEY',
    ];
    for (const key of requiredProd) {
      const val = env[key];
      if (typeof val !== 'string' || val.trim().length === 0) {
        throw new Error(`Missing required production env var: ${key}`);
      }
    }
    assertStrongUrlCreds(env['DATABASE_URL'], 'DATABASE_URL');
    assertStrongUrlCreds(env['RABBITMQ_URL'], 'RABBITMQ_URL', true);

    const normalizedPub = String(env['ADMIN_JWT_PUBLIC_KEY']).replace(/\\n/g, '\n').trim();
    const pubHash = crypto.createHash('sha256').update(normalizedPub).digest('hex');
    if (pubHash === DEV_ADMIN_PUBLIC_KEY_SHA256) {
      throw new Error('ADMIN_JWT_PUBLIC_KEY must not use the committed dev key in production.');
    }

    const tokenKeys = [
      'VERIFICATION_TOKEN',
      'VERIFICATION_INTERNAL_TOKEN',
      'ACTIVITY_TOKEN',
      'ACTIVITY_INTERNAL_TOKEN',
      'WALLET_TOKEN',
      'WALLET_INTERNAL_TOKEN',
      'PROGRESSION_TOKEN',
      'PROGRESSION_INTERNAL_TOKEN',
      'SUBSCRIPTION_TOKEN',
      'SUBSCRIPTION_INTERNAL_TOKEN',
      'CONFIG_TOKEN',
      'CONFIG_INTERNAL_TOKEN',
    ];
    for (const key of tokenKeys) {
      const val = env[key];
      if (typeof val === 'string' && val.trim().length > 0 && isWeakProdSecret(val, 16)) {
        throw new Error(`${key} must be a strong non-default secret in production.`);
      }
    }

    const seedPass = env['SEED_ADMIN_PASSWORD'];
    if (
      typeof seedPass === 'string' &&
      seedPass.trim().length > 0 &&
      isWeakProdSecret(seedPass, 12)
    ) {
      throw new Error('SEED_ADMIN_PASSWORD must be a strong non-default password in production.');
    }
  }

  return env;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return this.num('PORT', 3011);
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

  get rabbitmqUrl(): string {
    return this.config.get<string>('RABBITMQ_URL', 'amqp://guest:guest@localhost:5672');
  }

  get adminJwtPrivateKey(): string {
    return this.config.get<string>('ADMIN_JWT_PRIVATE_KEY', '');
  }

  get adminJwtPublicKey(): string {
    return this.config.get<string>('ADMIN_JWT_PUBLIC_KEY', '');
  }

  get adminJwtKid(): string {
    return this.config.get<string>('ADMIN_JWT_KID', 'admin-kid-1');
  }

  get accessTokenTtlS(): number {
    return this.num('ADMIN_ACCESS_TOKEN_TTL_S', 900);
  }

  get refreshTokenTtlDays(): number {
    return this.num('ADMIN_REFRESH_TOKEN_TTL_DAYS', 7);
  }

  get seedAdminEmail(): string {
    return this.config.get<string>('SEED_ADMIN_EMAIL', '').trim().toLowerCase();
  }

  get seedAdminPassword(): string {
    return this.config.get<string>('SEED_ADMIN_PASSWORD', '');
  }

  get argon2MemoryCost(): number {
    return this.num('ARGON2_MEMORY_KIB', 65536);
  }

  get argon2TimeCost(): number {
    return this.num('ARGON2_TIME_COST', 3);
  }

  get argon2Parallelism(): number {
    return this.num('ARGON2_PARALLELISM', 4);
  }

  get outboxPollIntervalMs(): number {
    return this.num('OUTBOX_POLL_INTERVAL_MS', 1000);
  }

  get outboxBatchSize(): number {
    return this.num('OUTBOX_BATCH_SIZE', 50);
  }

  get downstreamTimeoutMs(): number {
    return this.num('DOWNSTREAM_TIMEOUT_MS', 10000);
  }

  get verificationUrl(): string {
    return this.firstNonEmpty('VERIFICATION_URL', 'VERIFICATION_SERVICE_URL');
  }

  get verificationToken(): string {
    return this.firstNonEmpty('VERIFICATION_TOKEN', 'VERIFICATION_INTERNAL_TOKEN');
  }

  get activityUrl(): string {
    return this.firstNonEmpty('ACTIVITY_URL', 'ACTIVITY_SERVICE_URL');
  }

  get activityToken(): string {
    return this.firstNonEmpty('ACTIVITY_TOKEN', 'ACTIVITY_INTERNAL_TOKEN');
  }

  get walletUrl(): string {
    return this.firstNonEmpty('WALLET_URL', 'WALLET_SERVICE_URL');
  }

  get walletToken(): string {
    return this.firstNonEmpty('WALLET_TOKEN', 'WALLET_INTERNAL_TOKEN');
  }

  get progressionUrl(): string {
    return this.firstNonEmpty('PROGRESSION_URL', 'PROGRESSION_SERVICE_URL');
  }

  get progressionToken(): string {
    return this.firstNonEmpty('PROGRESSION_TOKEN', 'PROGRESSION_INTERNAL_TOKEN');
  }

  get subscriptionUrl(): string {
    return this.firstNonEmpty('SUBSCRIPTION_URL', 'SUBSCRIPTION_SERVICE_URL');
  }

  get subscriptionToken(): string {
    return this.firstNonEmpty('SUBSCRIPTION_TOKEN', 'SUBSCRIPTION_INTERNAL_TOKEN');
  }

  get configUrl(): string {
    return this.firstNonEmpty('CONFIG_URL', 'CONFIG_SERVICE_URL');
  }

  get configToken(): string {
    return this.firstNonEmpty('CONFIG_TOKEN', 'CONFIG_INTERNAL_TOKEN');
  }

  get supportMaxCoinAdjust(): number {
    return this.num('SUPPORT_MAX_COIN_ADJUST', 500);
  }

  get maxTrackDownloadBytes(): number {
    return this.num('MAX_TRACK_DOWNLOAD_BYTES', 5_242_880);
  }

  get maxTrackUncompressedBytes(): number {
    return this.num('MAX_TRACK_UNCOMPRESSED_BYTES', 20_971_520);
  }

  private firstNonEmpty(...keys: string[]): string {
    for (const key of keys) {
      const val = this.config.get<string>(key, '');
      if (val && val.trim().length > 0) {
        return val.trim();
      }
    }
    return '';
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
