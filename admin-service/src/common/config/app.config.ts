import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const VALID_NODE_ENVS = ['development', 'test', 'production'] as const;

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
    ['DOWNSTREAM_TIMEOUT_MS', 100, 120000],
    ['ARGON2_MEMORY_KIB', 1024, 1048576],
    ['ARGON2_TIME_COST', 1, 20],
    ['ARGON2_PARALLELISM', 1, 16],
    ['OUTBOX_POLL_INTERVAL_MS', 50, 60000],
    ['OUTBOX_BATCH_SIZE', 1, 500],
    ['SUPPORT_MAX_COIN_ADJUST', 1, 1_000_000],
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

  get verificationServiceUrl(): string {
    return this.config.get<string>('VERIFICATION_SERVICE_URL', '');
  }

  get verificationInternalToken(): string {
    return this.config.get<string>('VERIFICATION_INTERNAL_TOKEN', '');
  }

  get activityServiceUrl(): string {
    return this.config.get<string>('ACTIVITY_SERVICE_URL', '');
  }

  get activityInternalToken(): string {
    return this.config.get<string>('ACTIVITY_INTERNAL_TOKEN', '');
  }

  get walletServiceUrl(): string {
    return this.config.get<string>('WALLET_SERVICE_URL', '');
  }

  get walletInternalToken(): string {
    return this.config.get<string>('WALLET_INTERNAL_TOKEN', '');
  }

  get progressionServiceUrl(): string {
    return this.config.get<string>('PROGRESSION_SERVICE_URL', '');
  }

  get progressionInternalToken(): string {
    return this.config.get<string>('PROGRESSION_INTERNAL_TOKEN', '');
  }

  get subscriptionServiceUrl(): string {
    return this.config.get<string>('SUBSCRIPTION_SERVICE_URL', '');
  }

  get subscriptionInternalToken(): string {
    return this.config.get<string>('SUBSCRIPTION_INTERNAL_TOKEN', '');
  }

  get configServiceUrl(): string {
    return this.config.get<string>('CONFIG_SERVICE_URL', '');
  }

  get configInternalToken(): string {
    return this.config.get<string>('CONFIG_INTERNAL_TOKEN', '');
  }

  get supportMaxCoinAdjust(): number {
    return this.num('SUPPORT_MAX_COIN_ADJUST', 500);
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
