import { execSync } from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import * as jose from 'jose';
import request from 'supertest';
import appConfig from '../src/common/config/app.config';
import { TokenModule } from '../src/domain/token/token.module';
import { TokenService } from '../src/domain/token/token.service';
import { JwksModule } from '../src/modules/jwks/jwks.module';
import { createTestApp, TestContext } from './helpers/test-setup';

describe('JWKS Endpoint', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let ctx: TestContext;
  let prevDatabaseUrl: string | undefined;

  beforeAll(async () => {
    prevDatabaseUrl = process.env.DATABASE_URL;
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('identity_db')
      .withUsername('identity')
      .withPassword('identity_pass')
      .start();

    const dbUrl = pgContainer.getConnectionUri();
    process.env.DATABASE_URL = dbUrl;

    execSync('npx prisma migrate deploy', {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    ctx = await createTestApp({ managePostgres: false });
  }, 120_000);

  afterAll(async () => {
    if (ctx) {
      await ctx.cleanup();
    }
    if (pgContainer) {
      await pgContainer.stop();
    }
    if (prevDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = prevDatabaseUrl;
    }
  });

  it('GET /.well-known/jwks.json should return 200 with standard public key set and verify a guest token via standalone jose', async () => {
    const jwksRes = await request(ctx.app.getHttpServer())
      .get('/.well-known/jwks.json')
      .expect(200);

    expect(jwksRes.body).toHaveProperty('keys');
    expect(Array.isArray(jwksRes.body.keys)).toBe(true);
    expect(jwksRes.body.keys.length).toBeGreaterThanOrEqual(1);

    const key = jwksRes.body.keys[0];
    expect(key.kty).toBe('RSA');
    expect(key.alg).toBe('RS256');
    expect(key.use).toBe('sig');
    expect(typeof key.kid).toBe('string');
    expect(typeof key.n).toBe('string');
    expect(typeof key.e).toBe('string');

    const guestRes = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({ device_id: `jwks-api-device-${Date.now()}` })
      .expect(201);

    const accessToken = guestRes.body.data.access_token as string;
    const jwks = jose.createLocalJWKSet(jwksRes.body);
    const verified = await jose.jwtVerify(accessToken, jwks, { algorithms: ['RS256'] });
    expect(verified.payload.sub).toBe(guestRes.body.data.guest_id);
    expect(verified.payload['sub_type']).toBe('guest');
  });

  it.each(['real-newlines', 'escaped-newlines'] as const)(
    'GET /.well-known/jwks.json works and verifies signed tokens when configured with %s',
    async (mode) => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      const prevPriv = process.env.JWT_PRIVATE_KEY;
      const prevPub = process.env.JWT_PUBLIC_KEY;
      const prevKid = process.env.JWT_KID;

      process.env.JWT_PRIVATE_KEY =
        mode === 'escaped-newlines' ? privateKey.trim().replace(/\n/g, '\\n') : privateKey;
      process.env.JWT_PUBLIC_KEY =
        mode === 'escaped-newlines' ? publicKey.trim().replace(/\n/g, '\\n') : publicKey;
      process.env.JWT_KID = `kid-${mode}`;

      try {
        const moduleRef = await Test.createTestingModule({
          imports: [
            ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [appConfig] }),
            TokenModule,
            JwksModule,
          ],
        }).compile();

        const app = moduleRef.createNestApplication();
        await app.init();

        try {
          const jwksRes = await request(app.getHttpServer())
            .get('/.well-known/jwks.json')
            .expect(200);

          const tokenService = moduleRef.get(TokenService);
          const token = await tokenService.generateAccessToken({
            sub: `u_${mode}`,
            sub_type: 'user',
            premium: false,
          });

          const verified = await jose.jwtVerify(token, jose.createLocalJWKSet(jwksRes.body), {
            algorithms: ['RS256'],
          });
          expect(verified.payload.sub).toBe(`u_${mode}`);
          expect(verified.protectedHeader.kid).toBe(`kid-${mode}`);
        } finally {
          await app.close();
        }
      } finally {
        process.env.JWT_PRIVATE_KEY = prevPriv;
        process.env.JWT_PUBLIC_KEY = prevPub;
        process.env.JWT_KID = prevKid;
      }
    },
  );

  it('fails fast at startup with a clear error message when JWT_PUBLIC_KEY is invalid', async () => {
    const prevPriv = process.env.JWT_PRIVATE_KEY;
    const prevPub = process.env.JWT_PUBLIC_KEY;

    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    process.env.JWT_PRIVATE_KEY = privateKey;
    process.env.JWT_PUBLIC_KEY = 'invalid-public-key-value';

    try {
      await expect(
        Test.createTestingModule({
          imports: [
            ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [appConfig] }),
            TokenModule,
          ],
        }).compile(),
      ).rejects.toThrow(/Invalid JWT_PUBLIC_KEY at startup/);
    } finally {
      process.env.JWT_PRIVATE_KEY = prevPriv;
      process.env.JWT_PUBLIC_KEY = prevPub;
    }
  });
});
