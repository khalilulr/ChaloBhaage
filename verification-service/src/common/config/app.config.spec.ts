import * as fs from 'fs';
import * as path from 'path';
import { validateEnv } from './app.config';
import { validateRiskConfig } from './risk-config.provider';

describe('Environment & Risk Config Validation', () => {
  const validEnv = {
    PORT: '3003',
    DATABASE_URL: 'postgresql://verification:verification_pass@localhost:5435/verification_db',
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5674',
    IDENTITY_JWKS_URL: 'http://identity-service:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'dev-internal-token',
    ACTIVITY_SERVICE_URL: 'http://mock-activity-service:3002',
    ACTIVITY_SERVICE_TOKEN: 'dev-internal-token',
  };

  it('accepts valid environment variables', () => {
    expect(() => validateEnv(validEnv)).not.toThrow();
  });

  it('fails fast when required env vars are missing', () => {
    const incomplete = { ...validEnv } as Record<string, string | undefined>;
    delete incomplete.ACTIVITY_SERVICE_URL;
    expect(() => validateEnv(incomplete)).toThrow(/Missing required env var: ACTIVITY_SERVICE_URL/);
  });

  it('fails fast on out-of-range numeric env vars', () => {
    expect(() => validateEnv({ ...validEnv, PORT: '70000' })).toThrow(
      /Invalid numeric env var PORT/,
    );
    expect(() => validateEnv({ ...validEnv, APPEAL_WINDOW_DAYS: '0' })).toThrow(
      /Invalid numeric env var APPEAL_WINDOW_DAYS/,
    );
  });

  it('rejects weak or dev secrets in production', () => {
    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        DATABASE_URL:
          'postgresql://verification:strong-db-pass-1234@localhost:5435/verification_db',
        RABBITMQ_URL: 'amqp://rmq:strong-rmq-pass-1234@localhost:5674',
        INTERNAL_API_TOKEN: 'dev-internal-token',
        ACTIVITY_SERVICE_TOKEN: 'strong-activity-token-1234',
      }),
    ).toThrow(/INTERNAL_API_TOKEN/);

    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        DATABASE_URL:
          'postgresql://verification:strong-db-pass-1234@localhost:5435/verification_db',
        RABBITMQ_URL: 'amqp://guest:guest@localhost:5674',
        INTERNAL_API_TOKEN: 'strong-internal-token-1234',
        ACTIVITY_SERVICE_TOKEN: 'strong-activity-token-1234',
      }),
    ).toThrow(/RABBITMQ_URL/);
  });

  it('validates default config/risk-config.json against schema', () => {
    const cfgPath = path.resolve(__dirname, '../../../config/risk-config.json');
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as unknown;
    const cfg = validateRiskConfig(raw);
    expect(cfg.version).toBe(1);
    expect(cfg.levels.medium_from).toBe(30);
    expect(cfg.levels.high_from).toBe(60);
  });

  it('rejects risk config with missing keys, wrong types, or invalid bounds', () => {
    const cfgPath = path.resolve(__dirname, '../../../config/risk-config.json');
    const valid = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>;

    const missingKey = { ...valid };
    delete missingKey.suspicious_limit;
    expect(() => validateRiskConfig(missingKey)).toThrow(/Invalid risk config/);

    expect(() =>
      validateRiskConfig({
        ...valid,
        levels: { medium_from: 70, high_from: 60 },
      }),
    ).toThrow(/medium_from/);
  });
});
