import { validateEnv } from './app.config';

describe('validateEnv (config-service)', () => {
  const prodValid = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://cfg:strong-cfg-db-pass-1234@postgres:5432/config_db',
    RABBITMQ_URL: 'amqp://cfg:strong-cfg-rmq-pass-1234@rabbitmq:5672',
    IDENTITY_JWKS_URL: 'http://identity-service:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'strong-cfg-internal-token-1234',
  };

  it('accepts strong production env', () => {
    expect(() => validateEnv({ ...prodValid })).not.toThrow();
  });

  it('rejects weak secrets in production', () => {
    expect(() => validateEnv({ ...prodValid, INTERNAL_API_TOKEN: 'dev-internal-token' })).toThrow(
      /INTERNAL_API_TOKEN/,
    );

    expect(() =>
      validateEnv({
        ...prodValid,
        RABBITMQ_URL: 'amqp://guest:guest@rabbitmq:5672',
      }),
    ).toThrow(/RABBITMQ_URL/);
  });
});
