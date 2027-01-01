import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AppConfig, parseFcmServiceAccount, validateEnv } from './app.config';
import { validateTemplatesConfig } from './templates-config.provider';

describe('Notification Environment & Config Validation', () => {
  const validEnv: Record<string, unknown> = {
    PORT: '3010',
    DATABASE_URL:
      'postgresql://notification:strong-notification-pass-1234@localhost:5439/notification_db',
    RABBITMQ_URL: 'amqp://notif_user:strong-rmq-pass-1234@localhost:5675',
    IDENTITY_JWKS_URL: 'http://identity-service:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'strong-production-internal-token-1234',
  };

  const validServiceAccountJson = JSON.stringify({
    project_id: 'chalobhaage-prod',
    client_email: 'fcm@chalobhaage-prod.iam.gserviceaccount.com',
    private_key:
      '-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----\n',
  });

  it('defaults PUSH_MODE to log in development and test environments', () => {
    const devCfg = validateEnv({ ...validEnv, NODE_ENV: 'development' });
    expect(devCfg.PUSH_MODE).toBe('log');

    const testCfg = validateEnv({ ...validEnv, NODE_ENV: 'test' });
    expect(testCfg.PUSH_MODE).toBe('log');

    const appCfg = new AppConfig(new ConfigService(testCfg));
    expect(appCfg.pushMode).toBe('log');
    expect(appCfg.port).toBe(3010);
  });

  it('defaults PUSH_MODE to fcm in production and requires FCM_SERVICE_ACCOUNT_JSON', () => {
    expect(() => validateEnv({ ...validEnv, NODE_ENV: 'production' })).toThrow(
      /FCM_SERVICE_ACCOUNT_JSON/,
    );

    const prodCfg = validateEnv({
      ...validEnv,
      NODE_ENV: 'production',
      FCM_SERVICE_ACCOUNT_JSON: validServiceAccountJson,
    });
    expect(prodCfg.PUSH_MODE).toBe('fcm');
  });

  it('rejects invalid PUSH_MODE or malformed FCM_SERVICE_ACCOUNT_JSON', () => {
    expect(() => validateEnv({ ...validEnv, PUSH_MODE: 'apns' })).toThrow(/PUSH_MODE/);
    expect(() =>
      validateEnv({ ...validEnv, PUSH_MODE: 'fcm', FCM_SERVICE_ACCOUNT_JSON: 'not-json' }),
    ).toThrow(/valid JSON/);
    expect(() =>
      parseFcmServiceAccount(JSON.stringify({ project_id: 'p1', client_email: 'a@b.c' })),
    ).toThrow(/private_key/);
  });

  it('fails fast on missing required env vars or insecure production values', () => {
    const missing = { ...validEnv };
    delete missing.INTERNAL_API_TOKEN;
    expect(() => validateEnv(missing)).toThrow(/INTERNAL_API_TOKEN/);

    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        PUSH_MODE: 'log',
        IDENTITY_JWKS_URL: 'invalid-url',
      }),
    ).toThrow(/IDENTITY_JWKS_URL/);

    expect(() =>
      validateEnv({
        ...validEnv,
        NODE_ENV: 'production',
        PUSH_MODE: 'log',
        INTERNAL_API_TOKEN: 'short',
      }),
    ).toThrow(/INTERNAL_API_TOKEN/);
  });

  it('validates config/templates.json against templates.schema.json', () => {
    const templatesPath = path.resolve(__dirname, '../../../config/templates.json');
    const raw = JSON.parse(fs.readFileSync(templatesPath, 'utf-8')) as Record<string, unknown>;
    const cfg = validateTemplatesConfig(raw);

    expect(cfg.version).toBe(1);
    expect(cfg.templates['activity.verified'].body).toBe('Run verified');
    expect(cfg.templates['activity.flagged'].body).toBe('Run needs review');
    expect(cfg.templates['appeal.resolved'].body).toBe(
      'Your appeal has been reviewed. Open the app to see the result.',
    );
    expect(cfg.templates['level.cleared'].body).toBe('Level {level} cleared');
    expect(cfg.templates['rank.changed'].body).toBe('You reached {tier}');
    expect(cfg.templates['badge.awarded'].body).toBe('New badge');
    expect(cfg.templates['user.levels_blocked.changed'].true.body).toBe(
      'Levels are unavailable for your account',
    );
    expect(cfg.templates['user.levels_blocked.changed'].false.body).toBe(
      'Levels are available again',
    );

    const invalid = { ...raw, templates: { ...(raw.templates as Record<string, unknown>) } };
    delete invalid.templates['badge.awarded'];
    expect(() => validateTemplatesConfig(invalid)).toThrow(/Invalid templates config/);
  });

  it('refuses to start AppModule in production without FCM_SERVICE_ACCOUNT_JSON when PUSH_MODE=fcm', async () => {
    const savedEnv = { ...process.env };
    try {
      process.env = {
        ...savedEnv,
        NODE_ENV: 'production',
        PUSH_MODE: 'fcm',
        PORT: '3010',
        DATABASE_URL: String(validEnv.DATABASE_URL),
        RABBITMQ_URL: String(validEnv.RABBITMQ_URL),
        IDENTITY_JWKS_URL: String(validEnv.IDENTITY_JWKS_URL),
        INTERNAL_API_TOKEN: String(validEnv.INTERNAL_API_TOKEN),
        SKIP_DB_CONNECT: 'true',
        DISABLE_RABBITMQ: 'true',
        DISABLE_WORKERS: 'true',
      };
      delete process.env.FCM_SERVICE_ACCOUNT_JSON;

      const { AppModule } = await import('../../app.module');
      await expect(Test.createTestingModule({ imports: [AppModule] }).compile()).rejects.toThrow(
        /FCM_SERVICE_ACCOUNT_JSON/,
      );
    } finally {
      process.env = savedEnv;
    }
  });
});
