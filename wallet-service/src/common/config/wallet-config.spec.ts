import * as fs from 'fs';
import * as path from 'path';
import { validateEnv } from './app.config';
import { validateCoinConfig, validateShopConfig } from './wallet-config.provider';

describe('Wallet Environment & Config Validation', () => {
  const validEnv = {
    PORT: '3004',
    DATABASE_URL: 'postgresql://wallet:strong-wallet-password-1234@localhost:5437/wallet_db',
    RABBITMQ_URL: 'amqp://wallet_user:strong-rmq-password-1234@localhost:5675',
    IDENTITY_JWKS_URL: 'http://identity-service:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'strong-production-internal-token-1234',
  };

  it('accepts valid environment variables', () => {
    expect(() => validateEnv({ ...validEnv })).not.toThrow();
  });

  it('fails fast when required env vars are missing or invalid in production', () => {
    const missing = { ...validEnv } as Record<string, unknown>;
    delete missing.INTERNAL_API_TOKEN;
    expect(() => validateEnv(missing)).toThrow(/INTERNAL_API_TOKEN/);

    expect(() =>
      validateEnv({ ...validEnv, NODE_ENV: 'production', IDENTITY_JWKS_URL: 'invalid-url' }),
    ).toThrow(/IDENTITY_JWKS_URL/);

    expect(() =>
      validateEnv({ ...validEnv, NODE_ENV: 'production', INTERNAL_API_TOKEN: 'short' }),
    ).toThrow(/INTERNAL_API_TOKEN/);

    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://wallet:wallet_pass@localhost:5437/wallet_db',
      }),
    ).toThrow(/DATABASE_URL/);

    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        RABBITMQ_URL: 'amqp://guest:guest@localhost:5675',
      }),
    ).toThrow(/RABBITMQ_URL/);
  });

  it('validates default config/coin-config.json and rejects invalid bounds', () => {
    const coinPath = path.resolve(__dirname, '../../../config/coin-config.json');
    const raw = JSON.parse(fs.readFileSync(coinPath, 'utf-8')) as Record<string, unknown>;
    const cfg = validateCoinConfig(raw);
    expect(cfg.version).toBe(1);
    expect(cfg.max_coins_per_activity).toBe(1500);

    const missingKey = { ...raw };
    delete missingKey.max_coins_per_activity;
    expect(() => validateCoinConfig(missingKey)).toThrow(/Invalid coin config/);

    expect(() =>
      validateCoinConfig({
        ...raw,
        speed: { ...(raw.speed as Record<string, unknown>), min_factor: 2.0, max_factor: 1.0 },
      }),
    ).toThrow(/min_factor/);
  });

  it('validates default config/shop-config.json and rejects duplicate item ids', () => {
    const shopPath = path.resolve(__dirname, '../../../config/shop-config.json');
    const raw = JSON.parse(fs.readFileSync(shopPath, 'utf-8')) as {
      version: number;
      items: Array<Record<string, unknown>>;
    };
    const cfg = validateShopConfig(raw);
    expect(cfg.items).toHaveLength(3);

    expect(() =>
      validateShopConfig({
        version: 1,
        items: [raw.items[0], raw.items[0]],
      }),
    ).toThrow(/duplicate item id/i);
  });
});
