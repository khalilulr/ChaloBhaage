import { validateEnv } from './app.config';

describe('validateEnv', () => {
  const validEnv = () => ({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://share:share_pass@localhost:5432/share_db',
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'test-internal-token-123456',
    ACTIVITY_URL: 'http://localhost:3002',
    ROOM_URL: 'http://localhost:3006',
  });

  it('fills defaults for optional vars', () => {
    const res = validateEnv(validEnv());
    expect(res.PORT).toBe('3007');
    expect(res.S3_BUCKET).toBe('chalobhaage-cards');
    expect(res.PUBLIC_BASE_URL).toBe('http://localhost:3007');
  });

  it('throws on missing required env vars', () => {
    const env = validEnv();
    delete (env as Record<string, unknown>).ACTIVITY_URL;
    expect(() => validateEnv(env)).toThrow('Missing required env var: ACTIVITY_URL');
  });

  it('throws on out-of-range numeric env vars', () => {
    expect(() => validateEnv({ ...validEnv(), PORT: '70000' })).toThrow('Invalid numeric env var');
  });

  it('enforces strict URLs and secrets in production', () => {
    expect(() =>
      validateEnv({
        ...validEnv(),
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://share:strong-share-password@localhost:5432/share_db',
        RABBITMQ_URL: 'amqp://share:strong-rmq-password@localhost:5672',
        PUBLIC_BASE_URL: 'https://chalobhaage.in',
        S3_ACCESS_KEY: 'prod-access-key-1234',
        S3_SECRET_KEY: 'prod-secret-key-123456',
        INTERNAL_API_TOKEN: 'short',
      }),
    ).toThrow('INTERNAL_API_TOKEN');

    expect(() =>
      validateEnv({
        ...validEnv(),
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://share:strong-share-password@localhost:5432/share_db',
        RABBITMQ_URL: 'amqp://share:strong-rmq-password@localhost:5672',
        PUBLIC_BASE_URL: 'https://chalobhaage.in',
        S3_ACCESS_KEY: 'minioadmin',
        S3_SECRET_KEY: 'minioadmin',
        INTERNAL_API_TOKEN: 'strong-production-internal-token-1234',
      }),
    ).toThrow('S3_ACCESS_KEY');
  });
});
