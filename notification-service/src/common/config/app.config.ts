import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type PushMode = 'log' | 'fcm';

export interface FcmServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri: string;
}

const REQUIRED_VARS = [
  'DATABASE_URL',
  'RABBITMQ_URL',
  'IDENTITY_JWKS_URL',
  'INTERNAL_API_TOKEN',
] as const;

const NUMERIC_BOUNDS: Array<[string, number, number, number]> = [
  ['PORT', 3010, 1, 65535],
  ['DB_POOL_MAX', 20, 1, 200],
  ['CONSUMER_PREFETCH', 10, 1, 500],
  ['OUTBOX_POLL_INTERVAL_MS', 1000, 50, 60000],
  ['OUTBOX_BATCH_SIZE', 50, 1, 500],
  ['MERGE_BATCH_SIZE', 100, 1, 5000],
  ['JWKS_COOLDOWN_MS', 30000, 1000, 300000],
  ['WORKER_POLL_INTERVAL_MS', 1000, 10, 60000],
  ['WORKER_BATCH_SIZE', 50, 1, 500],
  ['MAX_DELIVERY_ATTEMPTS', 5, 1, 20],
  ['WORKER_RETRY_BASE_MS', 1000, 1, 60000],
  ['WORKER_RETRY_MAX_MS', 60000, 1, 300000],
];

export function parseFcmServiceAccount(raw: string): FcmServiceAccount {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid FCM_SERVICE_ACCOUNT_JSON: must be valid JSON.');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid FCM_SERVICE_ACCOUNT_JSON: expected JSON object.');
  }

  const record = parsed as Record<string, unknown>;
  const projectId = record.project_id;
  const clientEmail = record.client_email;
  const privateKey = record.private_key;
  const tokenUri = record.token_uri;

  if (typeof projectId !== 'string' || projectId.trim().length === 0) {
    throw new Error('Invalid FCM_SERVICE_ACCOUNT_JSON: missing project_id.');
  }
  if (typeof clientEmail !== 'string' || clientEmail.trim().length === 0) {
    throw new Error('Invalid FCM_SERVICE_ACCOUNT_JSON: missing client_email.');
  }
  if (typeof privateKey !== 'string' || privateKey.trim().length === 0) {
    throw new Error('Invalid FCM_SERVICE_ACCOUNT_JSON: missing private_key.');
  }
  if (
    tokenUri !== undefined &&
    (typeof tokenUri !== 'string' || !tokenUri.startsWith('https://'))
  ) {
    throw new Error('Invalid FCM_SERVICE_ACCOUNT_JSON: token_uri must be an HTTPS URL.');
  }

  return {
    project_id: projectId.trim(),
    client_email: clientEmail.trim(),
    private_key: privateKey,
    token_uri:
      typeof tokenUri === 'string' ? tokenUri.trim() : 'https://oauth2.googleapis.com/token',
  };
}

const WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'guest',
  'notification_pass',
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

  const rawPushMode = config.PUSH_MODE;
  const effectivePushMode =
    rawPushMode === undefined || rawPushMode === ''
      ? nodeEnv === 'production'
        ? 'fcm'
        : 'log'
      : String(rawPushMode).trim();

  if (effectivePushMode !== 'log' && effectivePushMode !== 'fcm') {
    throw new Error(`Invalid PUSH_MODE "${effectivePushMode}": expected "log" or "fcm".`);
  }
  config.PUSH_MODE = effectivePushMode;

  if (effectivePushMode === 'fcm') {
    const rawSa = config.FCM_SERVICE_ACCOUNT_JSON;
    if (typeof rawSa !== 'string' || rawSa.trim().length === 0) {
      throw new Error('Missing required env var when PUSH_MODE=fcm: FCM_SERVICE_ACCOUNT_JSON');
    }
    parseFcmServiceAccount(rawSa);
  }

  if (!config.TEMPLATES_CONFIG_PATH) {
    config.TEMPLATES_CONFIG_PATH = './config/templates.json';
  }

  return config;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return Number(this.config.get<string>('PORT', '3010'));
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

  get pushMode(): PushMode {
    const fallback = this.nodeEnv === 'production' ? 'fcm' : 'log';
    const val = this.config.get<string>('PUSH_MODE', fallback);
    return val === 'fcm' ? 'fcm' : 'log';
  }

  get fcmServiceAccount(): FcmServiceAccount | null {
    const raw = this.config.get<string>('FCM_SERVICE_ACCOUNT_JSON');
    if (!raw || raw.trim().length === 0) {
      return null;
    }
    return parseFcmServiceAccount(raw);
  }

  get templatesConfigPath(): string {
    return this.config.get<string>('TEMPLATES_CONFIG_PATH', './config/templates.json');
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

  get workerPollIntervalMs(): number {
    return Number(this.config.get<string>('WORKER_POLL_INTERVAL_MS', '1000'));
  }

  get workerBatchSize(): number {
    return Number(this.config.get<string>('WORKER_BATCH_SIZE', '50'));
  }

  get maxDeliveryAttempts(): number {
    return Number(this.config.get<string>('MAX_DELIVERY_ATTEMPTS', '5'));
  }

  get workerRetryBaseMs(): number {
    return Number(this.config.get<string>('WORKER_RETRY_BASE_MS', '1000'));
  }

  get workerRetryMaxMs(): number {
    return Number(this.config.get<string>('WORKER_RETRY_MAX_MS', '60000'));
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
