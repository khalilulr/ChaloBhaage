import * as crypto from 'crypto';
import { registerAs } from '@nestjs/config';
import { normalizePemKey } from '../../domain/token/pem-key';

const DEV_JWT_PUBLIC_KEY_SHA256 =
  '82178c63a0e53f036204cc8b90632572c92e72639d4396b4615a9c39964f2cea';

const WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'postgres',
  'minioadmin',
  'guest',
  'identity_pass',
  'admin123!',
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

function assertStrongUrlCreds(rawUrl: unknown, name: string, rejectDefaultGuest = false): void {
  const val = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!val) throw new Error(`Missing required env var in production: ${name}`);
  let parsed: URL;
  try {
    parsed = new URL(val);
  } catch {
    throw new Error(`Invalid URL in production: ${name}`);
  }
  const pass = parsed.password ? decodeURIComponent(parsed.password) : '';
  if (isWeakProdSecret(pass, 12)) {
    throw new Error(`${name} must use a strong non-default password in production.`);
  }
  if (rejectDefaultGuest && parsed.username === 'guest' && pass === 'guest') {
    throw new Error(`${name} must not use default guest/guest credentials in production.`);
  }
}

export function validateEnv(env: Record<string, unknown>): Record<string, unknown> {
  const nodeEnv = String(env['NODE_ENV'] ?? 'development');
  if (nodeEnv !== 'production') {
    return env;
  }

  assertStrongUrlCreds(env['DATABASE_URL'], 'DATABASE_URL');
  assertStrongUrlCreds(env['RABBITMQ_URL'], 'RABBITMQ_URL', true);

  if (isWeakProdSecret(env['INTERNAL_API_TOKEN'], 16)) {
    throw new Error('INTERNAL_API_TOKEN must be a strong non-default secret in production.');
  }

  const privKey = normalizePemKey(String(env['JWT_PRIVATE_KEY'] ?? '')).trim();
  const pubKey = normalizePemKey(String(env['JWT_PUBLIC_KEY'] ?? '')).trim();
  if (privKey.length < 100 || pubKey.length < 100) {
    throw new Error('JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required in production.');
  }
  const pubHash = crypto.createHash('sha256').update(pubKey).digest('hex');
  if (pubHash === DEV_JWT_PUBLIC_KEY_SHA256) {
    throw new Error(
      'JWT_PUBLIC_KEY / JWT_PRIVATE_KEY must be rotated (dev key rejected in production).',
    );
  }

  const emailMode = String(env['EMAIL_MODE'] ?? 'smtp')
    .trim()
    .toLowerCase();
  if (emailMode === 'smtp') {
    const smtpHost = String(env['SMTP_HOST'] ?? '').trim();
    if (!smtpHost) {
      throw new Error('SMTP_HOST is required in production when EMAIL_MODE=smtp.');
    }
    const smtpPass = String(env['SMTP_PASS'] ?? '');
    if (String(env['SMTP_USER'] ?? '').trim().length > 0 && isWeakProdSecret(smtpPass, 8)) {
      throw new Error('SMTP_PASS must not use a weak/dev placeholder in production.');
    }
  }

  return env;
}

export default registerAs('app', () => {
  const parsedPort = parseInt(process.env.PORT ?? '3001', 10);
  return {
    port: Number.isFinite(parsedPort) ? parsedPort : 3001,
    nodeEnv: process.env.NODE_ENV ?? 'development',
    logLevel: process.env.LOG_LEVEL ?? 'info',

    database: {
      url: process.env.DATABASE_URL,
    },

    rabbitmq: {
      url: process.env.RABBITMQ_URL,
    },

    jwt: {
      privateKey: normalizePemKey(process.env.JWT_PRIVATE_KEY ?? ''),
      publicKey: normalizePemKey(process.env.JWT_PUBLIC_KEY ?? ''),
      kid: process.env.JWT_KID ?? 'kid-1',
      accessTokenTtlS: parseInt(process.env.ACCESS_TOKEN_TTL_S ?? '900', 10),
      refreshTokenTtlDays: parseInt(process.env.REFRESH_TOKEN_TTL_DAYS ?? '30', 10),
    },

    guest: {
      expiryDays: parseInt(process.env.GUEST_EXPIRY_DAYS ?? '30', 10),
    },

    argon2: {
      memoryCost: parseInt(process.env.ARGON2_MEMORY_KIB ?? '65536', 10),
      timeCost: parseInt(process.env.ARGON2_TIME_COST ?? '3', 10),
      parallelism: parseInt(process.env.ARGON2_PARALLELISM ?? '4', 10),
    },

    google: {
      clientIds: (process.env.GOOGLE_CLIENT_IDS ?? '').split(',').filter(Boolean),
    },

    apple: {
      clientIds: (process.env.APPLE_CLIENT_IDS ?? '').split(',').filter(Boolean),
    },

    deletion: {
      graceDays: parseInt(process.env.DELETION_GRACE_DAYS ?? '7', 10),
    },

    internalApiToken: process.env.INTERNAL_API_TOKEN ?? '',

    passwordReset: {
      ttlMinutes: parseInt(process.env.PASSWORD_RESET_TTL_MINUTES ?? '30', 10),
      rateLimitMax: parseInt(process.env.PASSWORD_RESET_RATE_LIMIT_MAX ?? '5', 10),
      rateLimitWindowMinutes: parseInt(
        process.env.PASSWORD_RESET_RATE_LIMIT_WINDOW_MINUTES ?? '15',
        10,
      ),
      resetUrlBase: process.env.PASSWORD_RESET_URL_BASE ?? 'http://localhost:3000/reset-password',
    },
    email: {
      mode: (process.env.EMAIL_MODE ?? '').trim().toLowerCase(),
      smtpHost: process.env.SMTP_HOST ?? '',
      smtpPort: parseInt(process.env.SMTP_PORT ?? '587', 10),
      smtpSecure: process.env.SMTP_SECURE === 'true',
      smtpUser: process.env.SMTP_USER ?? '',
      smtpPass: process.env.SMTP_PASS ?? '',
      from: process.env.EMAIL_FROM ?? 'ChaloBhaage <noreply@chalobhaage.local>',
    },
    otel: {
      serviceName: process.env.OTEL_SERVICE_NAME ?? 'identity-service',
      exporterEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '',
    },
  };
});
