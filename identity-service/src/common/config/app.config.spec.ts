import * as crypto from 'crypto';
import { validateEnv } from './app.config';

describe('validateEnv (identity-service)', () => {
  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const prodValid = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://id:strong-id-db-pass-1234@postgres:5432/identity_db',
    RABBITMQ_URL: 'amqp://id:strong-id-rmq-pass-1234@rabbitmq:5672',
    JWT_PRIVATE_KEY: pair.privateKey,
    JWT_PUBLIC_KEY: pair.publicKey,
    INTERNAL_API_TOKEN: 'strong-id-internal-token-1234',
    EMAIL_MODE: 'smtp',
    SMTP_HOST: 'mail.example.com',
    SMTP_PASS: 'strong-smtp-password-1234',
  };

  it('accepts strong production config', () => {
    expect(() => validateEnv({ ...prodValid })).not.toThrow();
  });

  it('rejects weak secrets in production', () => {
    expect(() => validateEnv({ ...prodValid, INTERNAL_API_TOKEN: 'dev-internal-token' })).toThrow(
      /INTERNAL_API_TOKEN/,
    );

    expect(() =>
      validateEnv({
        ...prodValid,
        DATABASE_URL: 'postgresql://identity:identity_pass@postgres:5432/identity_db',
      }),
    ).toThrow(/DATABASE_URL/);
  });
});
