import { registerAs } from '@nestjs/config';
import { normalizePemKey } from '../../domain/token/pem-key';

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

    otel: {
      serviceName: process.env.OTEL_SERVICE_NAME ?? 'identity-service',
      exporterEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '',
    },
  };
});
