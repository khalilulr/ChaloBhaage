import { validateEnv } from './app.config';

describe('validateEnv (activity-service)', () => {
  const prodValid = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://act:strong-act-db-pass-1234@postgres:5432/activity_db',
    RABBITMQ_URL: 'amqp://act:strong-act-rmq-pass-1234@rabbitmq:5672',
    S3_BUCKET: 'chalobhaage-tracks',
    S3_ACCESS_KEY: 'prod-minio-access-1234',
    S3_SECRET_KEY: 'prod-minio-secret-1234',
    IDENTITY_JWKS_URL: 'http://identity-service:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'strong-act-internal-token-1234',
  };

  it('accepts strong production env', () => {
    expect(() => validateEnv({ ...prodValid })).not.toThrow();
  });

  it('rejects weak S3, DB, RabbitMQ, or internal tokens in production', () => {
    expect(() => validateEnv({ ...prodValid, S3_ACCESS_KEY: 'minioadmin' })).toThrow(
      /S3_ACCESS_KEY/,
    );
    expect(() => validateEnv({ ...prodValid, INTERNAL_API_TOKEN: 'change-me-1234567890' })).toThrow(
      /INTERNAL_API_TOKEN/,
    );
    expect(() =>
      validateEnv({
        ...prodValid,
        DATABASE_URL: 'postgresql://activity:activity_pass@postgres:5432/activity_db',
      }),
    ).toThrow(/DATABASE_URL/);
  });
});
