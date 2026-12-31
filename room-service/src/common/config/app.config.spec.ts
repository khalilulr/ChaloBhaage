import { validateEnv } from './app.config';

describe('app.config validateEnv', () => {
  const validEnv = {
    NODE_ENV: 'development',
    DATABASE_URL: 'postgresql://room:room@localhost:5432/room_db',
    REDIS_URL: 'redis://localhost:6379',
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'dev-internal-token-123456',
  };

  it('fills defaults and passes for valid development env', () => {
    const out = validateEnv({ ...validEnv });
    expect(out.PORT).toBe('3006');
    expect(out.DISCONNECT_HOLD_S).toBe('30');
    expect(out.TIE_WINDOW_M).toBe('10');
    expect(out.PUBLIC_BASE_URL).toBe('http://localhost:3000');
    expect(out.ROOM_NOTICE_VERSION).toBe('1');
  });

  it('throws on missing required vars', () => {
    const rest: Record<string, unknown> = { ...validEnv };
    delete rest.REDIS_URL;
    expect(() => validateEnv(rest)).toThrow('Missing required env var: REDIS_URL');
  });

  it('throws on invalid numeric bounds', () => {
    expect(() => validateEnv({ ...validEnv, DISCONNECT_HOLD_S: '0' })).toThrow(
      'Invalid numeric env var DISCONNECT_HOLD_S',
    );
  });

  it('enforces strong secret and HTTP(S) URLs in production', () => {
    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://room:strong-room-db-password@localhost:5432/room_db',
        REDIS_URL: 'redis://:strong-redis-password@localhost:6379',
        RABBITMQ_URL: 'amqp://room:strong-rmq-password@localhost:5672',
        PUBLIC_BASE_URL: 'https://chalobhaage.in',
        INTERNAL_API_TOKEN: 'change-me-short',
      }),
    ).toThrow('INTERNAL_API_TOKEN');

    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://room:strong-room-db-password@localhost:5432/room_db',
        REDIS_URL: 'redis://localhost:6379',
        RABBITMQ_URL: 'amqp://room:strong-rmq-password@localhost:5672',
        PUBLIC_BASE_URL: 'https://chalobhaage.in',
        INTERNAL_API_TOKEN: 'strong-production-token-1234',
      }),
    ).toThrow('REDIS_URL');
  });
});
