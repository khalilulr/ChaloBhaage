import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as crypto from 'crypto';
import http, { IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import * as jose from 'jose';
import request from 'supertest';
import { AuthModule } from '../src/auth/auth.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { AccessLogEntry } from '../src/common/logger/access-logger';
import { AppConfig } from '../src/config/app.config';
import {
  ACCESS_LOG_SINK,
  ProxyMiddleware,
} from '../src/proxy/proxy.middleware';
import { ProxyModule } from '../src/proxy/proxy.module';

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function startStubServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void,
): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => handler(req, res, Buffer.concat(chunks)));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function generateKey(kid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const pubObj = crypto.createPublicKey(publicKey);
  const exported = pubObj.export({ format: 'jwk' }) as jose.JWK;
  const jwk: jose.JWK = {
    kty: exported.kty,
    n: exported.n,
    e: exported.e,
    kid,
    alg: 'RS256',
    use: 'sig',
  };
  const signingKey = await jose.importPKCS8(privateKey, 'RS256');
  return { jwk, signingKey, kid };
}

async function signJwt(
  signingKey: jose.KeyLike,
  kid: string,
  claims: { sub: string; sub_type: 'guest' | 'user'; premium: boolean },
  expiresIn = '5m',
): Promise<string> {
  return new jose.SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(signingKey);
}

describe('Stub Upstream, Auth & Header Hygiene (Step 1)', () => {
  let jwksServer: Server;
  let jwksHits = 0;
  let activeJwks: jose.JWK[] = [];

  let identityStub: {
    server: Server;
    url: string;
    captured: CapturedRequest[];
  };
  let activityStub: {
    server: Server;
    url: string;
    captured: CapturedRequest[];
  };
  let verificationStub: {
    server: Server;
    url: string;
    captured: CapturedRequest[];
  };
  let configStub: { server: Server; url: string; captured: CapturedRequest[] };
  let subscriptionStub: {
    server: Server;
    url: string;
    captured: CapturedRequest[];
  };
  let shareStub: { server: Server; url: string; captured: CapturedRequest[] };
  let walletStub: { server: Server; url: string; captured: CapturedRequest[] };
  let roomStub: { server: Server; url: string; captured: CapturedRequest[] };

  let key1: Awaited<ReturnType<typeof generateKey>>;
  let key2: Awaited<ReturnType<typeof generateKey>>;

  let app: NestExpressApplication;
  let accessLogs: AccessLogEntry[] = [];

  beforeAll(async () => {
    key1 = await generateKey('kid-1');
    key2 = await generateKey('kid-2');
    activeJwks = [key1.jwk];

    const jwks = await startStubServer((_req, res) => {
      jwksHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: activeJwks }));
    });
    jwksServer = jwks.server;

    const makeEchoStub = async (serviceName: string) => {
      const captured: CapturedRequest[] = [];
      const stub = await startStubServer((req, res, body) => {
        captured.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: body.toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              service: serviceName,
              path: req.url,
              receivedHeaders: req.headers,
            },
            error: null,
          }),
        );
      });
      return { ...stub, captured };
    };

    identityStub = await makeEchoStub('identity');
    activityStub = await makeEchoStub('activity');
    verificationStub = await makeEchoStub('verification');
    configStub = await makeEchoStub('config');
    subscriptionStub = await makeEchoStub('subscription');
    shareStub = await makeEchoStub('share');
    walletStub = await makeEchoStub('wallet');
    roomStub = await makeEchoStub('room');

    delete process.env.SUBSCRIPTIONS_ENABLED;
    process.env.IDENTITY_JWKS_URL = `${jwks.url}/.well-known/jwks.json`;
    process.env.JWKS_COOLDOWN_MS = '0';
    process.env.IDENTITY_URL = identityStub.url;
    process.env.ACTIVITY_URL = activityStub.url;
    process.env.VERIFICATION_URL = verificationStub.url;
    process.env.CONFIG_URL = configStub.url;
    process.env.SUBSCRIPTION_URL = subscriptionStub.url;
    process.env.SHARE_URL = shareStub.url;
    process.env.WALLET_URL = walletStub.url;
    process.env.ROOM_URL = roomStub.url;

    @Module({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        AuthModule,
        ProxyModule,
      ],
      providers: [
        AppConfig,
        {
          provide: ACCESS_LOG_SINK,
          useValue: (entry: AccessLogEntry) => accessLogs.push(entry),
        },
      ],
    })
    class TestGatewayModule implements NestModule {
      configure(consumer: MiddlewareConsumer) {
        consumer
          .apply(ProxyMiddleware)
          .exclude({ path: 'health/live', method: RequestMethod.ALL })
          .forRoutes('*');
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [TestGatewayModule],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
    });
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([
      closeServer(jwksServer),
      closeServer(identityStub.server),
      closeServer(activityStub.server),
      closeServer(verificationStub.server),
      closeServer(configStub.server),
      closeServer(subscriptionStub.server),
      closeServer(shareStub.server),
      closeServer(walletStub.server),
      closeServer(roomStub.server),
    ]);
  });

  beforeEach(() => {
    identityStub.captured.length = 0;
    activityStub.captured.length = 0;
    verificationStub.captured.length = 0;
    configStub.captured.length = 0;
    subscriptionStub.captured.length = 0;
    shareStub.captured.length = 0;
    walletStub.captured.length = 0;
    roomStub.captured.length = 0;
    accessLogs = [];
  });

  it('rejects unlisted and blocked paths with 404 in standard envelope', async () => {
    for (const path of [
      '/internal/users',
      '/admin/stats',
      '/metrics',
      '/webhooks/stripe',
      '/webhooks/google/extra',
      '/v1/nonexistent',
    ]) {
      const res = await request(app.getHttpServer()).get(path);
      expect(res.status).toBe(404);
      expect(res.body.data).toBeNull();
      expect(res.body.error).toMatchObject({
        code: 'NOT_FOUND',
        trace_id: expect.any(String),
      });
    }
    expect(identityStub.captured).toHaveLength(0);
    expect(subscriptionStub.captured).toHaveLength(0);
  });

  it('rejects protected routes without token with 401 in standard envelope', async () => {
    const res = await request(app.getHttpServer()).get('/v1/me');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      data: null,
      error: {
        code: 'UNAUTHORIZED',
        message: expect.any(String),
        details: {},
        trace_id: expect.any(String),
      },
    });
    expect(identityStub.captured).toHaveLength(0);
  });

  it('rejects alg=none and HS256 tokens with 401', async () => {
    const unsignedHeader = Buffer.from(
      JSON.stringify({ alg: 'none', typ: 'JWT' }),
    ).toString('base64url');
    const unsignedPayload = Buffer.from(
      JSON.stringify({ sub: 'u_1', sub_type: 'user', premium: false }),
    ).toString('base64url');
    const noneToken = `${unsignedHeader}.${unsignedPayload}.`;

    const resNone = await request(app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${noneToken}`);
    expect(resNone.status).toBe(401);

    const hsToken = await new jose.SignJWT({
      sub: 'u_1',
      sub_type: 'user',
      premium: false,
    })
      .setProtectedHeader({ alg: 'HS256', kid: 'kid-1' })
      .sign(new TextEncoder().encode('super-secret-key-at-least-32-bytes'));

    const resHs = await request(app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${hsToken}`);
    expect(resHs.status).toBe(401);
  });

  it('verifies RS256 token, strips incoming X-User-*/X-Internal-Token/X-Admin-*, injects verified headers, forwards Authorization unchanged', async () => {
    const token = await signJwt(key1.signingKey, key1.kid, {
      sub: 'usr_123',
      sub_type: 'user',
      premium: true,
    });

    const res = await request(app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${token}`)
      .set('X-User-Id', 'spoofed-id')
      .set('X-User-Type', 'spoofed-type')
      .set('X-User-Extra', 'evil')
      .set('X-Internal-Token', 'spoofed-internal')
      .set('X-Admin-Role', 'superadmin');

    expect(res.status).toBe(200);
    expect(identityStub.captured).toHaveLength(1);
    const forwardedHeaders = identityStub.captured[0].headers;

    expect(forwardedHeaders['authorization']).toBe(`Bearer ${token}`);
    expect(forwardedHeaders['x-user-id']).toBe('usr_123');
    expect(forwardedHeaders['x-user-type']).toBe('user');
    expect(forwardedHeaders['x-user-premium']).toBe('true');
    expect(forwardedHeaders['x-trace-id']).toBeTruthy();

    expect(forwardedHeaders['x-user-extra']).toBeUndefined();
    expect(forwardedHeaders['x-internal-token']).toBeUndefined();
    expect(forwardedHeaders['x-admin-role']).toBeUndefined();
  });

  it('caches JWKS and refreshes automatically on unknown kid', async () => {
    const hitsBefore = jwksHits;
    const token1 = await signJwt(key1.signingKey, key1.kid, {
      sub: 'usr_cache',
      sub_type: 'user',
      premium: false,
    });

    const res1 = await request(app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${token1}`);
    expect(res1.status).toBe(200);
    const hitsAfterFirst = jwksHits;

    // Second request uses cache (no new JWKS HTTP fetch)
    const res2 = await request(app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${token1}`);
    expect(res2.status).toBe(200);
    expect(jwksHits).toBe(hitsAfterFirst);

    // Rotate JWKS to include key2, send token signed with kid-2 -> triggers refresh
    activeJwks = [key1.jwk, key2.jwk];
    const token2 = await signJwt(key2.signingKey, key2.kid, {
      sub: 'usr_rotated',
      sub_type: 'user',
      premium: true,
    });

    const res3 = await request(app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${token2}`);
    expect(res3.status).toBe(200);
    expect(jwksHits).toBeGreaterThan(hitsBefore);
    expect(identityStub.captured[2].headers['x-user-id']).toBe('usr_rotated');
  });

  it('allows public routes without token or with bad token (ignoring bad token) and strips spoofed headers', async () => {
    const resNoToken = await request(app.getHttpServer())
      .get('/v1/config')
      .set('X-User-Id', 'spoofed')
      .set('X-Internal-Token', 'secret')
      .set('X-Admin-Id', 'admin');

    expect(resNoToken.status).toBe(200);
    expect(configStub.captured).toHaveLength(1);
    expect(configStub.captured[0].headers['x-user-id']).toBeUndefined();
    expect(configStub.captured[0].headers['x-internal-token']).toBeUndefined();
    expect(configStub.captured[0].headers['x-admin-id']).toBeUndefined();
    expect(configStub.captured[0].headers['x-trace-id']).toBeTruthy();

    const resBadToken = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('Authorization', 'Bearer invalid.jwt.token')
      .set('X-User-Id', 'spoofed')
      .send({ email: 'a@b.com' });

    expect(resBadToken.status).toBe(200);
    expect(identityStub.captured).toHaveLength(1);
    expect(identityStub.captured[0].headers['x-user-id']).toBeUndefined();
    expect(identityStub.captured[0].headers['authorization']).toBe(
      'Bearer invalid.jwt.token',
    );
  });

  it('verifies valid token on public routes when provided (e.g. guest merge on /v1/auth/signup)', async () => {
    const guestToken = await signJwt(key1.signingKey, key1.kid, {
      sub: 'gst_99',
      sub_type: 'guest',
      premium: false,
    });

    const res = await request(app.getHttpServer())
      .post('/v1/auth/signup')
      .set('Authorization', `Bearer ${guestToken}`)
      .send({ email: 'new@example.com' });

    expect(res.status).toBe(200);
    expect(identityStub.captured).toHaveLength(1);
    expect(identityStub.captured[0].headers['x-user-id']).toBe('gst_99');
    expect(identityStub.captured[0].headers['x-user-type']).toBe('guest');
    expect(identityStub.captured[0].headers['x-user-premium']).toBe('false');
  });

  it('routes precedence & exact paths to correct stub upstreams and emits minimal access logs', async () => {
    const token = await signJwt(key1.signingKey, key1.kid, {
      sub: 'usr_route',
      sub_type: 'user',
      premium: false,
    });

    const appealRes = await request(app.getHttpServer())
      .post('/v1/activities/act_99/appeal')
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'gps glitch' });
    expect(appealRes.status).toBe(200);
    expect(verificationStub.captured).toHaveLength(1);
    expect(activityStub.captured).toHaveLength(0);

    const configRes = await request(app.getHttpServer()).get('/v1/config');
    expect(configRes.status).toBe(200);
    expect(configStub.captured).toHaveLength(1);

    const shareRes = await request(app.getHttpServer()).get('/s/short123');
    expect(shareRes.status).toBe(200);
    expect(shareStub.captured).toHaveLength(1);

    expect(accessLogs).toHaveLength(3);
    expect(Object.keys(accessLogs[0]).sort()).toEqual([
      'duration_ms',
      'method',
      'route',
      'status',
      'trace_id',
      'user_id',
    ]);
    expect(accessLogs[0]).toMatchObject({
      method: 'POST',
      route: '/v1/activities/{id}/appeal',
      status: 200,
      user_id: 'usr_route',
    });
  });

  it('routes POST /v1/activities/{id}/appeal to verification and other /v1/activities routes to activity', async () => {
    const token = await signJwt(key1.signingKey, key1.kid, {
      sub: 'usr_act',
      sub_type: 'user',
      premium: false,
    });

    const appealRes = await request(app.getHttpServer())
      .post('/v1/activities/act_123/appeal')
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'ok' });
    expect(appealRes.status).toBe(200);
    expect(verificationStub.captured).toHaveLength(1);
    expect(activityStub.captured).toHaveLength(0);

    const listRes = await request(app.getHttpServer())
      .get('/v1/activities')
      .set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);

    const uploadRes = await request(app.getHttpServer())
      .post('/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'run' });
    expect(uploadRes.status).toBe(200);

    expect(activityStub.captured).toHaveLength(2);
    expect(verificationStub.captured).toHaveLength(1);
  });

  it('rejects expired, tampered, and alg:none tokens on protected routes and ignores them on public routes', async () => {
    const expiredToken = await signJwt(
      key1.signingKey,
      key1.kid,
      { sub: 'usr_exp', sub_type: 'user', premium: false },
      '-60s',
    );

    const validToken = await signJwt(key1.signingKey, key1.kid, {
      sub: 'usr_tamper',
      sub_type: 'user',
      premium: false,
    });
    const parts = validToken.split('.');
    const flippedSig = (parts[2][0] === 'a' ? 'b' : 'a') + parts[2].slice(1);
    const tamperedToken = `${parts[0]}.${parts[1]}.${flippedSig}`;

    const noneHeader = Buffer.from(
      JSON.stringify({ alg: 'none', typ: 'JWT' }),
    ).toString('base64url');
    const nonePayload = Buffer.from(
      JSON.stringify({ sub: 'usr_none', sub_type: 'user', premium: true }),
    ).toString('base64url');
    const noneToken = `${noneHeader}.${nonePayload}.`;

    for (const badToken of [expiredToken, tamperedToken, noneToken]) {
      const protectedRes = await request(app.getHttpServer())
        .get('/v1/me')
        .set('Authorization', `Bearer ${badToken}`);
      expect(protectedRes.status).toBe(401);
      expect(protectedRes.body.error.code).toBe('UNAUTHORIZED');

      const publicRes = await request(app.getHttpServer())
        .get('/v1/config')
        .set('Authorization', `Bearer ${badToken}`);
      expect(publicRes.status).toBe(200);
      const lastCaptured = configStub.captured[configStub.captured.length - 1];
      expect(lastCaptured.headers['x-user-id']).toBeUndefined();
    }
    expect(identityStub.captured).toHaveLength(0);
    expect(configStub.captured).toHaveLength(3);
  });

  it('forwards exact path and query string to stub upstream for GET /v1/config and POST /v1/guests', async () => {
    const configRes = await request(app.getHttpServer()).get(
      '/v1/config?platform=android&v=2',
    );
    expect(configRes.status).toBe(200);
    expect(configStub.captured).toHaveLength(1);
    expect(configStub.captured[0].url).toBe('/v1/config?platform=android&v=2');

    const guestsRes = await request(app.getHttpServer())
      .post('/v1/guests?source=onboarding')
      .send({ device_id: 'dev_1' });
    expect(guestsRes.status).toBe(200);
    expect(identityStub.captured).toHaveLength(1);
    expect(identityStub.captured[0].url).toBe('/v1/guests?source=onboarding');
  });

  it('blocks purchase and subscription routes with 404 by default (SUBSCRIPTIONS_ENABLED=false) while keeping shop/Pro routes active', async () => {
    const userToken = await signJwt(key1.signingKey, key1.kid, {
      sub: 'usr_v1',
      sub_type: 'user',
      premium: false,
    });

    const subGet = await request(app.getHttpServer())
      .get('/v1/subscription')
      .set('Authorization', `Bearer ${userToken}`);
    expect(subGet.status).toBe(404);
    expect(subGet.body.error.code).toBe('NOT_FOUND');

    const subVerify = await request(app.getHttpServer())
      .post('/v1/subscription/verify')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        store: 'google',
        product_id: 'pro_monthly',
        purchase_token: 'tok',
      });
    expect(subVerify.status).toBe(404);
    expect(subVerify.body.error.code).toBe('NOT_FOUND');

    const subRestore = await request(app.getHttpServer())
      .post('/v1/subscription/restore')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ purchases: [] });
    expect(subRestore.status).toBe(404);
    expect(subRestore.body.error.code).toBe('NOT_FOUND');

    const webhookRes = await request(app.getHttpServer())
      .post('/webhooks/google')
      .send({ message: { data: 'abc' } });
    expect(webhookRes.status).toBe(404);
    expect(webhookRes.body.error.code).toBe('NOT_FOUND');

    expect(subscriptionStub.captured).toHaveLength(0);

    // Free coin-shop purchase and Pro-checked room paths routes remain routed with X-User-Premium preserved
    const shopRes = await request(app.getHttpServer())
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ item_id: 'streak_freeze' });
    expect(shopRes.status).toBe(200);
    expect(walletStub.captured).toHaveLength(1);
    expect(walletStub.captured[0].headers['x-user-premium']).toBe('false');

    const pathsRes = await request(app.getHttpServer())
      .get('/v1/rooms/rm_1/paths')
      .set('Authorization', `Bearer ${userToken}`);
    expect(pathsRes.status).toBe(200);
    expect(roomStub.captured).toHaveLength(1);
    expect(roomStub.captured[0].headers['x-user-premium']).toBe('false');
  });

  it('allows purchase and subscription routes when SUBSCRIPTIONS_ENABLED=true', async () => {
    const prevFlag = process.env.SUBSCRIPTIONS_ENABLED;
    process.env.SUBSCRIPTIONS_ENABLED = 'true';

    @Module({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        AuthModule,
        ProxyModule,
      ],
      providers: [AppConfig],
    })
    class EnabledSubsGatewayModule implements NestModule {
      configure(consumer: MiddlewareConsumer) {
        consumer.apply(ProxyMiddleware).forRoutes('*');
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [EnabledSubsGatewayModule],
    }).compile();
    const enabledApp = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
    });
    enabledApp.useGlobalFilters(new AllExceptionsFilter());
    await enabledApp.init();

    try {
      const userToken = await signJwt(key1.signingKey, key1.kid, {
        sub: 'usr_sub_on',
        sub_type: 'user',
        premium: false,
      });

      const subGet = await request(enabledApp.getHttpServer())
        .get('/v1/subscription')
        .set('Authorization', `Bearer ${userToken}`);
      expect(subGet.status).toBe(200);

      const subVerify = await request(enabledApp.getHttpServer())
        .post('/v1/subscription/verify')
        .set('Authorization', `Bearer ${userToken}`)
        .send({
          store: 'google',
          product_id: 'pro_monthly',
          purchase_token: 'tok',
        });
      expect(subVerify.status).toBe(200);

      const subRestore = await request(enabledApp.getHttpServer())
        .post('/v1/subscription/restore')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ purchases: [] });
      expect(subRestore.status).toBe(200);

      const webhookRes = await request(enabledApp.getHttpServer())
        .post('/webhooks/google')
        .send({ message: { data: 'abc' } });
      expect(webhookRes.status).toBe(200);

      expect(subscriptionStub.captured).toHaveLength(4);
    } finally {
      await enabledApp.close();
      if (prevFlag === undefined) {
        delete process.env.SUBSCRIPTIONS_ENABLED;
      } else {
        process.env.SUBSCRIPTIONS_ENABLED = prevFlag;
      }
    }
  });
});
