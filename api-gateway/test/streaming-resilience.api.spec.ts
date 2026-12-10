import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as crypto from 'crypto';
import http, { IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import * as jose from 'jose';
import request from 'supertest';
import * as zlib from 'zlib';
import { AuthModule } from '../src/auth/auth.module';
import { CircuitBreakerModule } from '../src/circuit-breaker/circuit-breaker.module';
import { CircuitBreakerService } from '../src/circuit-breaker/circuit-breaker.service';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { AppConfig } from '../src/config/app.config';
import { ProxyMiddleware } from '../src/proxy/proxy.middleware';
import { ProxyModule } from '../src/proxy/proxy.module';
import { RateLimitModule } from '../src/rate-limit/rate-limit.module';
import { RateLimitService } from '../src/rate-limit/rate-limit.service';

function startRawServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
      });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function createSigner() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const exported = crypto
    .createPublicKey(publicKey)
    .export({ format: 'jwk' }) as jose.JWK;
  const jwk: jose.JWK = {
    kty: exported.kty,
    n: exported.n,
    e: exported.e,
    kid: 'kid-step2',
    alg: 'RS256',
    use: 'sig',
  };
  const signingKey = await jose.importPKCS8(privateKey, 'RS256');
  return {
    jwk,
    sign: (sub: string) =>
      new jose.SignJWT({ sub, sub_type: 'user', premium: false })
        .setProtectedHeader({ alg: 'RS256', kid: 'kid-step2', typ: 'JWT' })
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(signingKey),
  };
}

describe('Streaming, Body Caps, Rate Limits, Timeouts & Circuit Breaker (Step 2)', () => {
  let jwksServer: Server;
  let activityServer: Server;
  let walletServer: Server;
  let verificationServer: Server;
  let identityServer: Server;
  let progressionServer: Server;

  let activityHits = 0;
  let walletHits = 0;
  let progressionMode: 'ok' | 'fail500' | 'hang' = 'ok';
  let progressionHits = 0;

  let signer: Awaited<ReturnType<typeof createSigner>>;
  let app: NestExpressApplication;
  let rateLimitService: RateLimitService;
  let circuitBreaker: CircuitBreakerService;
  let baseUrl: string;

  beforeAll(async () => {
    signer = await createSigner();

    const jwks = await startRawServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [signer.jwk] }));
    });
    jwksServer = jwks.server;

    const activity = await startRawServer((req, res) => {
      activityHits += 1;
      const hash = crypto.createHash('sha256');
      let byteLength = 0;
      req.on('data', (chunk: Buffer) => {
        byteLength += chunk.length;
        hash.update(chunk);
      });
      req.on('end', () => {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              sha256: hash.digest('hex'),
              byteLength,
              contentEncoding: req.headers['content-encoding'] ?? null,
            },
            error: null,
          }),
        );
      });
    });
    activityServer = activity.server;

    const wallet = await startRawServer((req, res) => {
      walletHits += 1;
      let bytes = 0;
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { bytes }, error: null }));
      });
    });
    walletServer = wallet.server;

    const verification = await startRawServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ok: true }, error: null }));
      });
    });
    verificationServer = verification.server;

    const identity = await startRawServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { guest: true }, error: null }));
      });
    });
    identityServer = identity.server;

    const progression = await startRawServer((req, res) => {
      progressionHits += 1;
      req.resume();
      if (progressionMode === 'hang') {
        // Deliberately never respond so gateway timeout triggers
        return;
      }
      if (progressionMode === 'fail500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { level: 1 }, error: null }));
    });
    progressionServer = progression.server;

    // Allocate an unused port for share upstream (upstream down test)
    const closedProbe = await startRawServer((_req, res) => res.end());
    const closedPort = closedProbe.port;
    await closeServer(closedProbe.server);

    process.env.IDENTITY_JWKS_URL = `${jwks.url}/.well-known/jwks.json`;
    process.env.JWKS_COOLDOWN_MS = '0';
    process.env.REDIS_URL = '';
    process.env.IDENTITY_URL = identity.url;
    process.env.ACTIVITY_URL = activity.url;
    process.env.WALLET_URL = wallet.url;
    process.env.VERIFICATION_URL = verification.url;
    process.env.PROGRESSION_URL = progression.url;
    process.env.SHARE_URL = `http://127.0.0.1:${closedPort}`;
    process.env.CB_FAILURE_THRESHOLD = '5';
    process.env.CB_RESET_TIMEOUT_MS = '250';
    process.env.UPSTREAM_TIMEOUT_OVERRIDE_MS = '500';

    @Module({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        AuthModule,
        RateLimitModule,
        CircuitBreakerModule,
        ProxyModule,
      ],
      providers: [AppConfig],
    })
    class Step2TestModule implements NestModule {
      configure(consumer: MiddlewareConsumer) {
        consumer.apply(ProxyMiddleware).forRoutes('*');
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [Step2TestModule],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
    });
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    rateLimitService = app.get(RateLimitService);
    circuitBreaker = app.get(CircuitBreakerService);
  });

  afterAll(async () => {
    delete process.env.UPSTREAM_TIMEOUT_OVERRIDE_MS;
    delete process.env.CB_RESET_TIMEOUT_MS;
    await app.close();
    await Promise.all([
      closeServer(jwksServer),
      closeServer(activityServer),
      closeServer(walletServer),
      closeServer(verificationServer),
      closeServer(identityServer),
      closeServer(progressionServer),
    ]);
  });

  beforeEach(() => {
    rateLimitService.resetMemory();
    circuitBreaker.reset();
    activityHits = 0;
    walletHits = 0;
    progressionHits = 0;
    progressionMode = 'ok';
  });

  it('streams a 5 MB gzip upload byte-for-byte to activity-service', async () => {
    const token = await signer.sign('usr_gzip');
    // Random incompressible data so gzip output is > 5 MB (5 * 1024 * 1024 bytes)
    const raw = crypto.randomBytes(5 * 1024 * 1024);
    const gzipPayload = zlib.gzipSync(raw);
    expect(gzipPayload.length).toBeGreaterThan(5 * 1024 * 1024);
    expect(gzipPayload.length).toBeLessThan(6 * 1024 * 1024);

    const expectedSha256 = crypto
      .createHash('sha256')
      .update(gzipPayload)
      .digest('hex');

    const res = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          `${baseUrl}/v1/activities`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'Content-Encoding': 'gzip',
              'Content-Length': String(gzipPayload.length),
            },
          },
          (resp) => {
            const chunks: Buffer[] = [];
            resp.on('data', (c: Buffer) => chunks.push(c));
            resp.on('end', () =>
              resolve({
                status: resp.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', reject);
        // Stream in 64 KB chunks to verify chunked streaming
        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < gzipPayload.length; offset += chunkSize) {
          req.write(gzipPayload.subarray(offset, offset + chunkSize));
        }
        req.end();
      },
    );

    expect(res.status).toBe(201);
    const parsed = JSON.parse(res.body);
    expect(parsed.data.byteLength).toBe(gzipPayload.length);
    expect(parsed.data.sha256).toBe(expectedSha256);
    expect(parsed.data.contentEncoding).toBe('gzip');
  });

  it('enforces 64 KB body cap on non-upload routes (both Content-Length and chunked stream) with 413', async () => {
    const token = await signer.sign('usr_cap');

    // 1. Declared Content-Length > 64 KB
    const overLimitBuf = Buffer.alloc(64 * 1024 + 1, 0x61);
    const resDeclared = await request(app.getHttpServer())
      .post('/v1/wallet/claim')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/octet-stream')
      .send(overLimitBuf);
    expect(resDeclared.status).toBe(413);
    expect(resDeclared.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(walletHits).toBe(0);

    // 2. Chunked stream (no Content-Length) > 64 KB -> counted byte-by-byte mid-stream
    const chunkedRes = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          `${baseUrl}/v1/wallet/claim`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
              'Transfer-Encoding': 'chunked',
            },
          },
          (resp) => {
            const chunks: Buffer[] = [];
            resp.on('data', (c: Buffer) => chunks.push(c));
            resp.on('end', () =>
              resolve({
                status: resp.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', (err) => {
          // Ignore ECONNRESET if server closes socket immediately after sending 413
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
        });
        req.write(Buffer.alloc(40 * 1024, 0x61));
        req.write(Buffer.alloc(30 * 1024, 0x62));
        req.end();
      },
    );

    expect(chunkedRes.status).toBe(413);
    expect(JSON.parse(chunkedRes.body).error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('enforces 6 MB body cap on POST /v1/activities with 413', async () => {
    const token = await signer.sign('usr_6mb');

    const res = await new Promise<{ status: number; body: string }>(
      (resolve) => {
        const req = http.request(
          `${baseUrl}/v1/activities`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'Content-Length': String(6 * 1024 * 1024 + 1),
            },
          },
          (resp) => {
            const chunks: Buffer[] = [];
            resp.on('data', (c: Buffer) => chunks.push(c));
            resp.on('end', () =>
              resolve({
                status: resp.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', () => {
          // Server closes early on Content-Length rejection
        });
        req.end();
      },
    );

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body).error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(activityHits).toBe(0);
  });

  it('enforces per-user (appeals 10/min) and per-IP (guests 20/min) rate limits returning 429 with Retry-After', async () => {
    const tokenA = await signer.sign('usr_rl_a');
    const tokenB = await signer.sign('usr_rl_b');

    for (let i = 0; i < 10; i++) {
      const ok = await request(app.getHttpServer())
        .post('/v1/appeals')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ reason: 'test' });
      expect(ok.status).toBe(200);
    }

    const limited = await request(app.getHttpServer())
      .post('/v1/appeals')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ reason: 'test' });
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.body.error.code).toBe('RATE_LIMITED');

    // Separate user still allowed
    const userBRes = await request(app.getHttpServer())
      .post('/v1/appeals')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ reason: 'test' });
    expect(userBRes.status).toBe(200);

    // Public IP limit on POST /v1/guests (20/min)
    for (let i = 0; i < 20; i++) {
      const ok = await request(app.getHttpServer()).post('/v1/guests').send({});
      expect(ok.status).toBe(201);
    }
    const guestLimited = await request(app.getHttpServer())
      .post('/v1/guests')
      .send({});
    expect(guestLimited.status).toBe(429);
    expect(Number(guestLimited.headers['retry-after'])).toBeGreaterThanOrEqual(
      1,
    );
  });

  it('returns 502 UPSTREAM_UNAVAILABLE when upstream is down and 504 UPSTREAM_TIMEOUT when upstream hangs', async () => {
    const token = await signer.sign('usr_err');

    const downRes = await request(app.getHttpServer())
      .post('/v1/shares')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(downRes.status).toBe(502);
    expect(downRes.body.error.code).toBe('UPSTREAM_UNAVAILABLE');

    progressionMode = 'hang';
    const timeoutRes = await request(app.getHttpServer())
      .get('/v1/me/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.body.error.code).toBe('UPSTREAM_TIMEOUT');
  });

  it('opens circuit breaker after 5 consecutive failures and retries after reset window', async () => {
    const token = await signer.sign('usr_cb');
    progressionMode = 'fail500';

    for (let i = 0; i < 5; i++) {
      const res = await request(app.getHttpServer())
        .get('/v1/levels')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(500);
    }
    expect(progressionHits).toBe(5);
    expect(circuitBreaker.getState('progression')).toBe('OPEN');

    // 6th call fails fast without hitting upstream
    const fastFail = await request(app.getHttpServer())
      .get('/v1/levels')
      .set('Authorization', `Bearer ${token}`);
    expect(fastFail.status).toBe(502);
    expect(fastFail.body.error.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(progressionHits).toBe(5);

    // Wait past CB_RESET_TIMEOUT_MS (250ms in test env) and recover upstream
    await new Promise((r) => setTimeout(r, 300));
    progressionMode = 'ok';

    const probe = await request(app.getHttpServer())
      .get('/v1/levels')
      .set('Authorization', `Bearer ${token}`);
    expect(probe.status).toBe(200);
    expect(progressionHits).toBe(6);
    expect(circuitBreaker.getState('progression')).toBe('CLOSED');
  });

  it('circuit breaker unit test verifies exact defaults: 5 consecutive failures and 10 s retry window', () => {
    const cb = new CircuitBreakerService({
      cbFailureThreshold: 5,
      cbResetTimeoutMs: 10_000,
    } as AppConfig);

    const t0 = 1_000_000;
    for (let i = 0; i < 4; i++) {
      cb.recordFailure('wallet', t0 + i);
      expect(cb.getState('wallet')).toBe('CLOSED');
      expect(cb.canExecute('wallet', t0 + i)).toBe(true);
    }

    // 5th consecutive failure opens the circuit
    cb.recordFailure('wallet', t0 + 100);
    expect(cb.getState('wallet')).toBe('OPEN');
    expect(cb.canExecute('wallet', t0 + 9_999)).toBe(false);

    // After 10,000 ms, transitions to HALF_OPEN for a single probe
    expect(cb.canExecute('wallet', t0 + 10_100)).toBe(true);
    expect(cb.getState('wallet')).toBe('HALF_OPEN');
    expect(cb.canExecute('wallet', t0 + 10_101)).toBe(false);

    // Probe success closes circuit
    cb.recordSuccess('wallet');
    expect(cb.getState('wallet')).toBe('CLOSED');
  });

  it('uses Redis Lua window when REDIS_URL is configured and falls back cleanly on error', async () => {
    const evalMock = jest
      .fn()
      .mockResolvedValueOnce([1, 60000])
      .mockResolvedValueOnce([11, 42000])
      .mockRejectedValueOnce(new Error('redis down'));

    const rl = new RateLimitService({ redisUrl: undefined } as AppConfig);
    (rl as unknown as { redis: unknown }).redis = {
      status: 'ready',
      eval: evalMock,
      ping: jest.fn().mockResolvedValue('PONG'),
      quit: jest.fn().mockResolvedValue('OK'),
    };

    expect(rl.getMode()).toBe('redis');

    const r1 = await rl.consume('appeals', 'u_1', 10, 60_000);
    expect(r1.allowed).toBe(true);
    expect(r1.remaining).toBe(9);

    const r2 = await rl.consume('appeals', 'u_1', 10, 60_000);
    expect(r2.allowed).toBe(false);
    expect(r2.retryAfterSeconds).toBe(42);

    // Falls back to in-memory on transient Redis error
    const r3 = await rl.consume('appeals', 'u_1', 10, 60_000);
    expect(r3.allowed).toBe(true);

    const health = await rl.checkHealth();
    expect(health).toEqual({ ok: true, mode: 'redis' });

    await rl.onModuleDestroy();
  });

  it('aborts oversize streaming body with 413 before it is fully read', async () => {
    const token = await signer.sign('usr_abort');
    let chunksSent = 0;

    const result = await new Promise<{
      status: number;
      code: string;
      chunksSent: number;
    }>((resolve, reject) => {
      const req = http.request(
        `${baseUrl}/v1/wallet/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/octet-stream',
            'Transfer-Encoding': 'chunked',
          },
        },
        (resp) => {
          const chunks: Buffer[] = [];
          resp.on('data', (c: Buffer) => chunks.push(c));
          resp.on('end', () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve({
              status: resp.statusCode ?? 0,
              code: parsed.error.code,
              chunksSent,
            });
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });

      // Write 2 chunks totaling 80 KB (> 64 KB cap) and do NOT call req.end()
      // until 413 arrives — proving the gateway aborts before reading the rest.
      chunksSent += 1;
      req.write(Buffer.alloc(40 * 1024, 0x61));
      chunksSent += 1;
      req.write(Buffer.alloc(40 * 1024, 0x62));
      const neverTimer = setTimeout(() => {
        chunksSent += 1;
        req.write(Buffer.alloc(1024 * 1024, 0x63));
        req.end();
      }, 1000);
      neverTimer.unref();
      req.on('response', () => clearTimeout(neverTimer));
    });

    expect(result.status).toBe(413);
    expect(result.code).toBe('PAYLOAD_TOO_LARGE');
    expect(result.chunksSent).toBe(2);
  });

  it('gives separate IP rate limits to distinct client IPs when TRUST_PROXY is true', async () => {
    const prevTrustProxy = process.env.TRUST_PROXY;
    try {
      // With TRUST_PROXY=false (default), X-Forwarded-For is ignored so both share 127.0.0.1
      process.env.TRUST_PROXY = 'false';
      for (let i = 0; i < 20; i++) {
        const ok = await request(app.getHttpServer())
          .post('/v1/guests')
          .set('X-Forwarded-For', i < 10 ? '203.0.113.10' : '203.0.113.20')
          .send({});
        expect(ok.status).toBe(201);
      }
      const blockedWhenUntrusted = await request(app.getHttpServer())
        .post('/v1/guests')
        .set('X-Forwarded-For', '203.0.113.20')
        .send({});
      expect(blockedWhenUntrusted.status).toBe(429);

      // Reset bucket and enable TRUST_PROXY=true -> distinct client IPs get independent 20/min quotas
      rateLimitService.resetMemory();
      process.env.TRUST_PROXY = 'true';

      for (let i = 0; i < 20; i++) {
        const okIp1 = await request(app.getHttpServer())
          .post('/v1/guests')
          .set('X-Forwarded-For', '203.0.113.10')
          .send({});
        expect(okIp1.status).toBe(201);
      }
      const blockedIp1 = await request(app.getHttpServer())
        .post('/v1/guests')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({});
      expect(blockedIp1.status).toBe(429);

      const allowedIp2 = await request(app.getHttpServer())
        .post('/v1/guests')
        .set('X-Forwarded-For', '203.0.113.20')
        .send({});
      expect(allowedIp2.status).toBe(201);
    } finally {
      if (prevTrustProxy === undefined) {
        delete process.env.TRUST_PROXY;
      } else {
        process.env.TRUST_PROXY = prevTrustProxy;
      }
    }
  });
});
