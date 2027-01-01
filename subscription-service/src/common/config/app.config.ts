import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const REQUIRED_VARS = [
  'DATABASE_URL',
  'RABBITMQ_URL',
  'IDENTITY_JWKS_URL',
  'INTERNAL_API_TOKEN',
] as const;

const NUMERIC_BOUNDS: Array<[string, number, number, number]> = [
  ['PORT', 3008, 1, 65535],
  ['DB_POOL_MAX', 20, 1, 200],
  ['CONSUMER_PREFETCH', 10, 1, 500],
  ['OUTBOX_POLL_INTERVAL_MS', 1000, 50, 60000],
  ['OUTBOX_BATCH_SIZE', 50, 1, 500],
  ['JWKS_COOLDOWN_MS', 30000, 1000, 300000],
];

export type StoreMode = 'fake' | 'live';

const WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'guest',
  'subscription_pass',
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

  const rawStoreMode = String(config.STORE_MODE ?? 'fake')
    .trim()
    .toLowerCase();
  if (rawStoreMode !== 'fake' && rawStoreMode !== 'live') {
    throw new Error('Invalid STORE_MODE: expected "fake" or "live".');
  }
  config.STORE_MODE = rawStoreMode;

  if (rawStoreMode === 'live') {
    const pkg = String(config.GOOGLE_PLAY_PACKAGE ?? config.GOOGLE_PLAY_PACKAGE_NAME ?? '').trim();
    const saRaw = String(
      config.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? config.GOOGLE_SERVICE_ACCOUNT_JSON ?? '',
    ).trim();

    if (pkg.length === 0) {
      throw new Error('Missing required env var in live mode: GOOGLE_PLAY_PACKAGE');
    }
    if (saRaw.length === 0) {
      throw new Error('Missing required env var in live mode: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON');
    }

    let parsedSa: Record<string, unknown>;
    try {
      parsedSa = JSON.parse(saRaw) as Record<string, unknown>;
    } catch {
      throw new Error('Invalid GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: must be valid JSON.');
    }
    if (
      !parsedSa ||
      typeof parsedSa !== 'object' ||
      typeof parsedSa.client_email !== 'string' ||
      parsedSa.client_email.trim().length === 0 ||
      typeof parsedSa.private_key !== 'string' ||
      parsedSa.private_key.trim().length === 0
    ) {
      throw new Error(
        'Invalid GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: client_email and private_key are required.',
      );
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
    const webhookSecret = String(
      config.WEBHOOK_SECRET ?? config.GOOGLE_WEBHOOK_SECRET ?? '',
    ).trim();
    if (webhookSecret.length > 0 && isWeakProdSecret(webhookSecret, 16)) {
      throw new Error('WEBHOOK_SECRET must be a strong non-default secret in production.');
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

  return config;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return Number(this.config.get<string>('PORT', '3008'));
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

  get storeMode(): StoreMode {
    const raw = this.config.get<string>('STORE_MODE', 'fake').trim().toLowerCase();
    return raw === 'live' ? 'live' : 'fake';
  }

  get googlePlayPackage(): string {
    const primary = this.config.get<string>('GOOGLE_PLAY_PACKAGE', '').trim();
    if (primary.length > 0) {
      return primary;
    }
    return this.config.get<string>('GOOGLE_PLAY_PACKAGE_NAME', '').trim();
  }

  get googlePlayPackageName(): string {
    return this.googlePlayPackage;
  }

  get googlePlayServiceAccountJson(): string {
    const primary = this.config.get<string>('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', '').trim();
    if (primary.length > 0) {
      return primary;
    }
    return this.config.get<string>('GOOGLE_SERVICE_ACCOUNT_JSON', '').trim();
  }

  get googleServiceAccountJson(): string {
    return this.googlePlayServiceAccountJson;
  }

  get webhookSecret(): string {
    const primary = this.config.get<string>('WEBHOOK_SECRET', '').trim();
    if (primary.length > 0) {
      return primary;
    }
    return this.config.get<string>('GOOGLE_WEBHOOK_SECRET', '').trim();
  }

  get googleWebhookSecret(): string {
    return this.webhookSecret;
  }

  get googlePubsubAudience(): string {
    return this.config.get<string>('GOOGLE_PUBSUB_AUDIENCE', '');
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
