import * as crypto from 'crypto';
import { validateEnv } from './app.config';

describe('validateEnv', () => {
  it('accepts valid development defaults', () => {
    expect(validateEnv({ NODE_ENV: 'development', PORT: '3011' })).toBeDefined();
  });

  it('rejects invalid PORT or NODE_ENV', () => {
    expect(() => validateEnv({ NODE_ENV: 'staging' })).toThrow(/Invalid NODE_ENV/);
    expect(() => validateEnv({ NODE_ENV: 'test', PORT: '99999' })).toThrow(/Invalid PORT/);
  });

  it('requires critical secrets and rejects weak defaults in production', () => {
    expect(() => validateEnv({ NODE_ENV: 'production' })).toThrow(
      /Missing required production env var/,
    );

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://admin:strong-admin-db-pass@localhost:5432/admin_db',
        RABBITMQ_URL: 'amqp://admin:strong-rmq-pass-1234@localhost:5672',
        ADMIN_JWT_PRIVATE_KEY: privateKey,
        ADMIN_JWT_PUBLIC_KEY: publicKey,
        WALLET_INTERNAL_TOKEN: 'dev-internal-token',
      }),
    ).toThrow(/WALLET_INTERNAL_TOKEN/);

    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://admin:strong-admin-db-pass@localhost:5432/admin_db',
        RABBITMQ_URL: 'amqp://admin:strong-rmq-pass-1234@localhost:5672',
        ADMIN_JWT_PRIVATE_KEY: privateKey,
        ADMIN_JWT_PUBLIC_KEY: publicKey,
        SEED_ADMIN_PASSWORD: 'Admin123!',
      }),
    ).toThrow(/SEED_ADMIN_PASSWORD/);
  });
});
