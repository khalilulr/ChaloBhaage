import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const REQUIRED_VARS = [
  'DATABASE_URL',
  'REDIS_URL',
  'RABBITMQ_URL',
  'IDENTITY_JWKS_URL',
  'INTERNAL_API_TOKEN',
] as const;

const NUMERIC_BOUNDS: Array<[string, number, number, number]> = [
  ['PORT', 3006, 1, 65535],
  ['DB_POOL_MAX', 20, 1, 200],
  ['CONSUMER_PREFETCH', 10, 1, 500],
  ['OUTBOX_POLL_INTERVAL_MS', 1000, 50, 60000],
  ['OUTBOX_BATCH_SIZE', 50, 1, 500],
  ['JWKS_COOLDOWN_MS', 30000, 1000, 300000],
  ['IDENTITY_TIMEOUT_MS', 5000, 500, 30000],
  ['DISCONNECT_HOLD_S', 30, 1, 300],
  ['TIE_WINDOW_M', 10, 0, 1000],
  ['ROOM_RETENTION_DAYS', 30, 1, 365],
  ['DISCONNECT_FINISH_GRACE_S', 300, 0, 3600],
];

const DEFAULT_NOTICE_LINES = [
  'Live rooms share your real-time progress with other participants.',
  'Guest participants restrict the room to results-only mode.',
];

const WEAK_SECRETS = new Set(['secret', 'password', 'changeme', 'postgres', 'guest', 'room_pass']);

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
    if (!jwks.startsWith('http://') && !jwks.startsWith('https://')) {
      throw new Error('IDENTITY_JWKS_URL must be a valid HTTP(S) URL in production.');
    }
    if (!publicBase.startsWith('http://') && !publicBase.startsWith('https://')) {
      throw new Error('PUBLIC_BASE_URL must be a valid HTTP(S) URL in production.');
    }
    if (isWeakProdSecret(token, 16)) {
      throw new Error('INTERNAL_API_TOKEN must be a strong non-default secret in production.');
    }
    assertStrongUrlCreds(config.DATABASE_URL, 'DATABASE_URL');
    assertStrongUrlCreds(config.REDIS_URL, 'REDIS_URL');
    assertStrongUrlCreds(config.RABBITMQ_URL, 'RABBITMQ_URL', true);
  }

  if (
    typeof config.ROOM_NOTICE_VERSION === 'string' &&
    config.ROOM_NOTICE_VERSION.trim().length > 0
  ) {
    config.__EXPLICIT_NOTICE_VERSION = 'true';
  }
  if (typeof config.DISCONNECT_HOLD_S === 'string' && config.DISCONNECT_HOLD_S.trim().length > 0) {
    config.__EXPLICIT_DISCONNECT_HOLD_S = 'true';
  }
  if (
    typeof config.ROOM_RETENTION_DAYS === 'string' &&
    config.ROOM_RETENTION_DAYS.trim().length > 0
  ) {
    config.__EXPLICIT_ROOM_RETENTION_DAYS = 'true';
  }
  if (
    typeof config.DISCONNECT_FINISH_GRACE_S === 'string' &&
    config.DISCONNECT_FINISH_GRACE_S.trim().length > 0
  ) {
    config.__EXPLICIT_DISCONNECT_FINISH_GRACE_S = 'true';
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
    config.PUBLIC_BASE_URL = 'http://localhost:3000';
  }
  if (!config.ROOM_NOTICE_VERSION || String(config.ROOM_NOTICE_VERSION).trim().length === 0) {
    config.ROOM_NOTICE_VERSION = '1';
  }

  return config;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return Number(this.config.get<string>('PORT', '3006'));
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

  get redisUrl(): string {
    return this.config.getOrThrow<string>('REDIS_URL');
  }

  get rabbitmqUrl(): string {
    return this.config.getOrThrow<string>('RABBITMQ_URL');
  }

  get identityJwksUrl(): string {
    return this.config.getOrThrow<string>('IDENTITY_JWKS_URL');
  }

  get identityUrl(): string {
    const explicit =
      this.config.get<string>('IDENTITY_URL') ?? this.config.get<string>('IDENTITY_BASE_URL');
    if (explicit && explicit.trim().length > 0) {
      return explicit.trim().replace(/\/+$/, '');
    }
    return new URL(this.identityJwksUrl).origin;
  }

  get identityTimeoutMs(): number {
    return Number(this.config.get<string>('IDENTITY_TIMEOUT_MS', '5000'));
  }

  get jwksCooldownMs(): number {
    return Number(this.config.get<string>('JWKS_COOLDOWN_MS', '30000'));
  }

  get internalApiToken(): string {
    return this.config.getOrThrow<string>('INTERNAL_API_TOKEN');
  }

  get activityUrl(): string | null {
    const raw =
      this.config.get<string>('ACTIVITY_URL') ?? this.config.get<string>('ACTIVITY_SERVICE_URL');
    if (!raw || raw.trim().length === 0) {
      return null;
    }
    return raw.trim().replace(/\/+$/, '');
  }

  get activityToken(): string {
    const raw =
      this.config.get<string>('ACTIVITY_TOKEN') ??
      this.config.get<string>('ACTIVITY_SERVICE_TOKEN');
    if (raw && raw.trim().length > 0) {
      return raw.trim();
    }
    return this.internalApiToken;
  }

  get verificationUrl(): string | null {
    const raw =
      this.config.get<string>('VERIFICATION_URL') ??
      this.config.get<string>('VERIFICATION_SERVICE_URL');
    if (!raw || raw.trim().length === 0) {
      return null;
    }
    return raw.trim().replace(/\/+$/, '');
  }

  get verificationToken(): string {
    const raw =
      this.config.get<string>('VERIFICATION_TOKEN') ??
      this.config.get<string>('VERIFICATION_SERVICE_TOKEN');
    if (raw && raw.trim().length > 0) {
      return raw.trim();
    }
    return this.internalApiToken;
  }

  get publicBaseUrl(): string {
    return this.config.get<string>('PUBLIC_BASE_URL', 'http://localhost:3000').replace(/\/+$/, '');
  }

  get roomNoticeVersion(): string {
    return this.config.get<string>('ROOM_NOTICE_VERSION', '1');
  }

  get explicitRoomNoticeVersion(): string | null {
    if (this.config.get<string>('__EXPLICIT_NOTICE_VERSION') !== 'true') {
      return null;
    }
    const raw = this.config.get<string>('ROOM_NOTICE_VERSION', '').trim();
    return raw.length > 0 ? raw : null;
  }

  get explicitRoomNoticeLines(): string[] | null {
    const raw = this.config.get<string>('ROOM_NOTICE_LINES');
    if (!raw || raw.trim().length === 0) {
      return null;
    }
    return this.roomNoticeLines;
  }

  get explicitDisconnectHoldS(): number | null {
    if (this.config.get<string>('__EXPLICIT_DISCONNECT_HOLD_S') !== 'true') {
      return null;
    }
    return this.disconnectHoldS;
  }

  get explicitRoomRetentionDays(): number | null {
    if (this.config.get<string>('__EXPLICIT_ROOM_RETENTION_DAYS') !== 'true') {
      return null;
    }
    return this.roomRetentionDays;
  }

  get explicitDisconnectFinishGraceS(): number | null {
    if (this.config.get<string>('__EXPLICIT_DISCONNECT_FINISH_GRACE_S') !== 'true') {
      return null;
    }
    return this.disconnectFinishGraceS;
  }

  get disconnectFinishGraceS(): number {
    return Number(this.config.get<string>('DISCONNECT_FINISH_GRACE_S', '300'));
  }

  get roomNoticeLines(): string[] {
    const raw = this.config.get<string>('ROOM_NOTICE_LINES');
    if (!raw || raw.trim().length === 0) {
      return [...DEFAULT_NOTICE_LINES];
    }
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string' && x.length > 0)) {
          return parsed;
        }
      } catch {
        // fall through to pipe-delimited parsing
      }
    }
    const lines = trimmed
      .split('|')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return lines.length > 0 ? lines : [...DEFAULT_NOTICE_LINES];
  }

  get disconnectHoldS(): number {
    return Number(this.config.get<string>('DISCONNECT_HOLD_S', '30'));
  }

  get tieWindowM(): number {
    return Number(this.config.get<string>('TIE_WINDOW_M', '10'));
  }

  get roomRetentionDays(): number {
    return Number(this.config.get<string>('ROOM_RETENTION_DAYS', '30'));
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
