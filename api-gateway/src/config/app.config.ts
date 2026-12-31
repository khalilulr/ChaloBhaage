import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UpstreamService } from './route-table';

export const DEFAULT_UPSTREAM_PORTS: Record<UpstreamService, number> = {
  identity: 3001,
  activity: 3002,
  verification: 3003,
  wallet: 3004,
  progression: 3005,
  room: 3006,
  share: 3007,
  subscription: 3008,
  config: 3009,
  notification: 3010,
};

const WEAK_SECRET_EXACT = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'minioadmin',
  'guest',
  'redis',
  'test',
]);

function isWeakSecret(val: string, minLen = 16): boolean {
  const s = val.trim();
  const lower = s.toLowerCase();
  if (s.length < minLen) return true;
  if (WEAK_SECRET_EXACT.has(lower)) return true;
  return (
    lower.startsWith('dev-') ||
    lower.startsWith('change-me') ||
    lower.startsWith('replace-with') ||
    lower.startsWith('placeholder')
  );
}

export function validateEnv(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const nodeEnv = String(config.NODE_ENV ?? 'development');
  if (nodeEnv === 'production') {
    const token = String(config.INTERNAL_API_TOKEN ?? '').trim();
    if (isWeakSecret(token, 16)) {
      throw new Error(
        'INTERNAL_API_TOKEN must be a strong non-default secret in production.',
      );
    }
    const jwks = String(config.IDENTITY_JWKS_URL ?? '').trim();
    if (!jwks.startsWith('http://') && !jwks.startsWith('https://')) {
      throw new Error(
        'IDENTITY_JWKS_URL must be a valid HTTP(S) URL in production.',
      );
    }
    const redisUrlRaw = String(config.REDIS_URL ?? '').trim();
    if (!redisUrlRaw) {
      throw new Error('REDIS_URL is required in production.');
    }
    let redisParsed: URL;
    try {
      redisParsed = new URL(redisUrlRaw);
    } catch {
      throw new Error('REDIS_URL must be a valid URL in production.');
    }
    if (
      !redisParsed.password ||
      isWeakSecret(decodeURIComponent(redisParsed.password), 12)
    ) {
      throw new Error(
        'REDIS_URL must include a strong password in production.',
      );
    }
  }
  return config;
}

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return this.num('PORT', 3000);
  }

  get nodeEnv(): string {
    return this.config.get<string>('NODE_ENV', 'development');
  }

  get logLevel(): string {
    return this.config.get<string>('LOG_LEVEL', 'info');
  }

  get trustProxy(): boolean {
    return this.config.get<string>('TRUST_PROXY', 'false') === 'true';
  }

  get swaggerEnabled(): boolean {
    const raw = this.config.get<string>('SWAGGER_ENABLED');
    if (raw !== undefined && raw.trim() !== '') {
      return raw.trim().toLowerCase() === 'true';
    }
    return this.nodeEnv !== 'production';
  }

  get allowedOrigins(): string[] {
    const raw = this.config.get<string>('ALLOWED_ORIGINS', '');
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  get subscriptionsEnabled(): boolean {
    const raw = this.config.get<string>('SUBSCRIPTIONS_ENABLED', 'false');
    return String(raw).trim().toLowerCase() === 'true';
  }

  get publicUrl(): string {
    const explicit =
      this.config.get<string>('GATEWAY_PUBLIC_URL') ??
      this.config.get<string>('PUBLIC_BASE_URL');
    if (explicit && explicit.trim().length > 0) {
      return explicit.trim().replace(/\/+$/, '');
    }
    return `http://localhost:${this.port}`;
  }

  get identityJwksUrl(): string {
    const explicit = this.config.get<string>('IDENTITY_JWKS_URL');
    if (explicit && explicit.trim().length > 0) {
      return explicit.trim();
    }
    return `${this.getUpstreamUrl('identity')}/.well-known/jwks.json`;
  }

  get jwksCacheMaxAgeMs(): number {
    return this.num('JWKS_CACHE_MAX_AGE_MS', 15 * 60 * 1000);
  }

  get jwksCooldownMs(): number {
    return this.num('JWKS_COOLDOWN_MS', 5_000);
  }

  get internalApiToken(): string {
    return this.config.get<string>('INTERNAL_API_TOKEN', '');
  }

  get redisUrl(): string | undefined {
    const raw = this.config.get<string>('REDIS_URL');
    return raw && raw.trim().length > 0 ? raw.trim() : undefined;
  }

  get cbFailureThreshold(): number {
    return this.num('CB_FAILURE_THRESHOLD', 5);
  }

  get cbResetTimeoutMs(): number {
    return this.num('CB_RESET_TIMEOUT_MS', 10_000);
  }

  get upstreamTimeoutOverrideMs(): number | undefined {
    const raw = this.config.get<string | number>(
      'UPSTREAM_TIMEOUT_OVERRIDE_MS',
    );
    if (raw === undefined || raw === null || raw === '') return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  getUpstreamUrl(service: UpstreamService): string {
    const envKey = `${service.toUpperCase()}_URL`;
    const configured = this.config.get<string>(envKey);
    if (configured && configured.trim().length > 0) {
      return configured.trim().replace(/\/+$/, '');
    }
    return `http://localhost:${DEFAULT_UPSTREAM_PORTS[service]}`;
  }

  getAllUpstreamUrls(): Record<UpstreamService, string> {
    const services = Object.keys(DEFAULT_UPSTREAM_PORTS) as UpstreamService[];
    const result = {} as Record<UpstreamService, string>;
    for (const svc of services) {
      result[svc] = this.getUpstreamUrl(svc);
    }
    return result;
  }

  private num(key: string, fallback: number): number {
    const raw = this.config.get<string | number>(key);
    if (raw === undefined || raw === null || raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
}
