import { validateEnv } from '../src/config/app.config';

describe('validateEnv (api-gateway)', () => {
  const prodValid = {
    NODE_ENV: 'production',
    REDIS_URL: 'redis://:strong-redis-password-1234@redis:6379',
    IDENTITY_JWKS_URL: 'http://identity-service:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'strong-gateway-internal-token-1234',
  };

  it('accepts strong production config', () => {
    expect(() => validateEnv({ ...prodValid })).not.toThrow();
  });

  it('rejects missing Redis password or weak internal token in production', () => {
    expect(() =>
      validateEnv({ ...prodValid, REDIS_URL: 'redis://redis:6379' }),
    ).toThrow(/REDIS_URL/);

    expect(() =>
      validateEnv({ ...prodValid, INTERNAL_API_TOKEN: 'dev-internal-token' }),
    ).toThrow(/INTERNAL_API_TOKEN/);
  });
});
