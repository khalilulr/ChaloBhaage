import { Writable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { exportPKCS8, generateKeyPair } from 'jose';
import pino from 'pino';
import { AppConfig, validateEnv } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { REDACT_PATHS } from '../../common/logger/logger.factory';
import { SubscriptionStatus } from '../../domain';
import { AppleVerifier } from './apple.verifier';
import { FakeVerifier } from './fake.verifier';
import { ServiceAccountTokenProvider } from './google-access-token.provider';
import { GoogleHttpClient, GoogleHttpTimeoutError } from './google-http.client';
import { GooglePlayVerifier, mapGoogleSubscriptionState } from './google-play.verifier';
import { StoreVerifierResolver } from './store-verifier.resolver';

describe('GooglePlayVerifier, ServiceAccountTokenProvider, Resolver & Live Config', () => {
  const baseConfig = {
    storeMode: 'live',
    googlePlayPackage: 'in.chalobhaage.app',
  } as AppConfig;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each<[string, Record<string, unknown> | undefined, SubscriptionStatus]>([
    ['SUBSCRIPTION_STATE_ACTIVE', undefined, 'active'],
    ['SUBSCRIPTION_STATE_IN_GRACE_PERIOD', undefined, 'grace'],
    ['SUBSCRIPTION_STATE_CANCELED', undefined, 'cancelled'],
    ['SUBSCRIPTION_STATE_EXPIRED', undefined, 'expired'],
    ['SUBSCRIPTION_STATE_ON_HOLD', undefined, 'expired'],
    ['SUBSCRIPTION_STATE_PAUSED', undefined, 'expired'],
    ['SUBSCRIPTION_STATE_PENDING', undefined, 'expired'],
    ['SUBSCRIPTION_STATE_UNSPECIFIED', undefined, 'expired'],
    ['SUBSCRIPTION_STATE_REFUNDED', undefined, 'refunded'],
    ['SUBSCRIPTION_STATE_REVOKED', undefined, 'refunded'],
    ['SUBSCRIPTION_STATE_EXPIRED', { reason: 'refund' }, 'refunded'],
  ])(
    'maps Google subscriptionState=%s (revocation=%o) -> %s',
    (state, revocationContext, expected) => {
      expect(mapGoogleSubscriptionState(state, revocationContext)).toBe(expected);
    },
  );

  it('maps expiryTime, autoRenewingPlan, latestOrderId, and omits secrets from logs', async () => {
    const httpClient: GoogleHttpClient = {
      request: jest.fn().mockResolvedValue({
        status: 200,
        body: JSON.stringify({
          kind: 'androidpublisher#subscriptionPurchaseV2',
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
          latestOrderId: 'GPA.1234-5678-9012-34567..2',
          lineItems: [
            {
              productId: 'pro_monthly',
              expiryTime: '2027-01-15T10:00:00.000Z',
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        }),
      }),
    };
    const tokenProvider = {
      getAccessToken: jest.fn().mockResolvedValue('ya29.super-secret-oauth-token'),
    };

    const logSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const verifier = new GooglePlayVerifier(baseConfig, httpClient, tokenProvider);

    const result = await verifier.verify({
      store: 'google',
      product_id: 'pro_monthly',
      purchase_token: 'gp_secret_purchase_token_xyz',
    });

    expect(result).toMatchObject({
      store: 'google',
      product_id: 'pro_monthly',
      original_txn_id: 'GPA.1234-5678-9012-34567',
      status: 'active',
      auto_renew: true,
    });
    expect(result.current_period_end.toISOString()).toBe('2027-01-15T10:00:00.000Z');
    expect(httpClient.request).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/in.chalobhaage.app/purchases/subscriptionsv2/tokens/gp_secret_purchase_token_xyz',
      headers: { Authorization: 'Bearer ya29.super-secret-oauth-token' },
      timeoutMs: 5000,
    });
    expect(JSON.stringify(result.raw)).not.toContain('gp_secret_purchase_token_xyz');
    expect(JSON.stringify(result.raw)).not.toContain('ya29.super-secret-oauth-token');
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('does not retry on 4xx and maps 404/400/410 to RECEIPT_INVALID (422) without logging tokens', async () => {
    const httpClient: GoogleHttpClient = {
      request: jest.fn().mockResolvedValue({ status: 404, body: '{"error":"not found"}' }),
    };
    const tokenProvider = { getAccessToken: jest.fn().mockResolvedValue('ya29.secret-tok') };
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const verifier = new GooglePlayVerifier(baseConfig, httpClient, tokenProvider);

    try {
      await verifier.verify({
        store: 'google',
        product_id: 'pro_monthly',
        purchase_token: 'sensitive_purchase_token_404',
      });
      fail('Expected RECEIPT_INVALID');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.RECEIPT_INVALID);
      expect((err as AppException).getStatus()).toBe(422);
    }

    expect(httpClient.request).toHaveBeenCalledTimes(1);
    const loggedText = JSON.stringify(warnSpy.mock.calls);
    expect(loggedText).not.toContain('sensitive_purchase_token_404');
    expect(loggedText).not.toContain('ya29.secret-tok');
  });

  it('retries once on 5xx and fails with 502 if retry also returns 5xx', async () => {
    const httpClient: GoogleHttpClient = {
      request: jest
        .fn()
        .mockResolvedValueOnce({ status: 503, body: 'unavailable' })
        .mockResolvedValueOnce({
          status: 200,
          body: JSON.stringify({
            subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
            latestOrderId: 'GPA.9999',
            lineItems: [{ productId: 'pro_monthly', expiryTime: '2027-02-01T00:00:00.000Z' }],
          }),
        }),
    };
    const tokenProvider = { getAccessToken: jest.fn().mockResolvedValue('ya29.tok') };
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const verifier = new GooglePlayVerifier(baseConfig, httpClient, tokenProvider);
    const ok = await verifier.verify({
      store: 'google',
      product_id: 'pro_monthly',
      purchase_token: 'tok_retry_ok',
    });
    expect(ok.status).toBe('grace');
    expect(httpClient.request).toHaveBeenCalledTimes(2);

    const failingHttp: GoogleHttpClient = {
      request: jest
        .fn()
        .mockResolvedValueOnce({ status: 500, body: 'err1' })
        .mockResolvedValueOnce({ status: 502, body: 'err2' }),
    };
    const verifier2 = new GooglePlayVerifier(baseConfig, failingHttp, tokenProvider);
    await expect(
      verifier2.verify({
        store: 'google',
        product_id: 'pro_monthly',
        purchase_token: 'tok_retry_fail',
      }),
    ).rejects.toMatchObject({ status: 502 });
    expect(failingHttp.request).toHaveBeenCalledTimes(2);
  });

  it('throws 504 on 5s client timeout without retrying', async () => {
    const httpClient: GoogleHttpClient = {
      request: jest.fn().mockRejectedValue(new GoogleHttpTimeoutError()),
    };
    const tokenProvider = { getAccessToken: jest.fn().mockResolvedValue('ya29.tok') };
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const verifier = new GooglePlayVerifier(baseConfig, httpClient, tokenProvider);
    await expect(
      verifier.verify({
        store: 'google',
        product_id: 'pro_monthly',
        purchase_token: 'tok_timeout',
      }),
    ).rejects.toMatchObject({ status: 504 });
    expect(httpClient.request).toHaveBeenCalledTimes(1);
  });

  it('ServiceAccountTokenProvider signs JWT assertion, caches token, and never logs secrets', async () => {
    const { privateKey } = await generateKeyPair('RS256', { extractable: true });
    const pem = await exportPKCS8(privateKey);
    const saJson = JSON.stringify({
      client_email: 'sub-svc@chalobhaage.iam.gserviceaccount.com',
      private_key: pem,
      token_uri: 'https://oauth2.googleapis.com/token',
    });

    const httpClient: GoogleHttpClient = {
      request: jest.fn().mockResolvedValue({
        status: 200,
        body: JSON.stringify({ access_token: 'ya29.minted-token', expires_in: 3600 }),
      }),
    };
    const cfg = { googlePlayServiceAccountJson: saJson } as AppConfig;
    const provider = new ServiceAccountTokenProvider(cfg, httpClient);

    const t1 = await provider.getAccessToken();
    const t2 = await provider.getAccessToken();
    expect(t1).toBe('ya29.minted-token');
    expect(t2).toBe('ya29.minted-token');
    expect(httpClient.request).toHaveBeenCalledTimes(1);

    // Pino redaction strips tokens, purchaseToken, private_key, client_email, x-webhook-secret
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const logger = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, sink);
    logger.info({
      purchase_token: 'secret-pt',
      access_token: 'secret-at',
      private_key: pem,
      client_email: 'sa@example.com',
      headers: { 'x-webhook-secret': 'wh-sec' },
    });
    const logged = chunks.join('');
    expect(logged).not.toContain('secret-pt');
    expect(logged).not.toContain('secret-at');
    expect(logged).not.toContain('BEGIN PRIVATE KEY');
    expect(logged).not.toContain('sa@example.com');
    expect(logged).not.toContain('wh-sec');
  });

  it('StoreVerifierResolver switches between FakeVerifier and GooglePlayVerifier and validateEnv fails fast in live mode', () => {
    const fake = new FakeVerifier();
    const googlePlay = {} as GooglePlayVerifier;
    const apple = new AppleVerifier();

    const fakeResolver = new StoreVerifierResolver(
      { storeMode: 'fake' } as AppConfig,
      fake,
      googlePlay,
      apple,
    );
    expect(fakeResolver.resolve('google')).toBe(fake);
    expect(fakeResolver.resolve('apple')).toBe(apple);

    const liveResolver = new StoreVerifierResolver(
      { storeMode: 'live' } as AppConfig,
      fake,
      googlePlay,
      apple,
    );
    expect(liveResolver.resolve('google')).toBe(googlePlay);
    expect(liveResolver.resolve('apple')).toBe(apple);

    const baseEnv = {
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      RABBITMQ_URL: 'amqp://localhost:5672',
      IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
      INTERNAL_API_TOKEN: 'strong-internal-secret-1234',
      STORE_MODE: 'live',
    };

    expect(() => validateEnv({ ...baseEnv })).toThrow('GOOGLE_PLAY_PACKAGE');
    expect(() => validateEnv({ ...baseEnv, GOOGLE_PLAY_PACKAGE: 'in.chalobhaage.app' })).toThrow(
      'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
    );
    expect(() =>
      validateEnv({
        ...baseEnv,
        GOOGLE_PLAY_PACKAGE: 'in.chalobhaage.app',
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: 'not-json',
      }),
    ).toThrow('must be valid JSON');
    expect(() =>
      validateEnv({
        ...baseEnv,
        GOOGLE_PLAY_PACKAGE: 'in.chalobhaage.app',
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'a@b.c' }),
      }),
    ).toThrow('client_email and private_key');

    const valid = validateEnv({
      ...baseEnv,
      GOOGLE_PLAY_PACKAGE: 'in.chalobhaage.app',
      GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: 'a@b.c',
        private_key: '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----',
      }),
    });
    expect(valid.STORE_MODE).toBe('live');

    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://sub:strong-sub-password-1234@postgres:5432/subscription_db',
        RABBITMQ_URL: 'amqp://sub:strong-rmq-password-1234@rabbitmq:5672',
        IDENTITY_JWKS_URL: 'http://identity-service:3001/.well-known/jwks.json',
        INTERNAL_API_TOKEN: 'dev-internal-token',
      }),
    ).toThrow(/INTERNAL_API_TOKEN/);
  });
});
