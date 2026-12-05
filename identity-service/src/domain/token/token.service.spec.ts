import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as jose from 'jose';
import { TokenService } from './token.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

describe('TokenService', () => {
  let service: TokenService;
  let privateKeyPem: string;
  let publicKeyPem: string;
  const kid = 'kid-test-1';

  beforeAll(() => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    privateKeyPem = privateKey;
    publicKeyPem = publicKey;
  });

  beforeEach(() => {
    const configMock = {
      get: (key: string, defaultValue?: unknown) => {
        if (key === 'app.jwt.privateKey') return privateKeyPem;
        if (key === 'app.jwt.publicKey') return publicKeyPem;
        if (key === 'app.jwt.kid') return kid;
        if (key === 'app.jwt.accessTokenTtlS') return 900;
        return defaultValue;
      },
    } as unknown as ConfigService;

    service = new TokenService(configMock);
  });

  it('should generate fallback keys when env config is empty', () => {
    const emptyConfig = {
      get: () => '',
    } as unknown as ConfigService;

    const devService = new TokenService(emptyConfig);
    expect(devService).toBeDefined();
  });

  describe('generateAccessToken & verifyAccessToken', () => {
    it('should throw error when sub or sub_type is missing in generateAccessToken', async () => {
      await expect(service.generateAccessToken({ premium: false } as any)).rejects.toThrow(
        'generateAccessToken requires sub (or id) and sub_type (or type)',
      );
    });

    it('should issue a valid RS256 JWT with correct claims and kid header', async () => {
      const token = await service.generateAccessToken({
        sub: 'u_123',
        sub_type: 'user',
        premium: true,
      });

      expect(typeof token).toBe('string');

      const header = jose.decodeProtectedHeader(token);
      expect(header.alg).toBe('RS256');
      expect(header.kid).toBe(kid);

      const payload = await service.verifyAccessToken(token);
      expect(payload.sub).toBe('u_123');
      expect(payload.sub_type).toBe('user');
      expect(payload.premium).toBe(true);
    });

    it('should support guest tokens with sub_type guest', async () => {
      const token = await service.generateAccessToken({
        id: 'g_456',
        type: 'guest',
        premium: false,
      });

      const payload = await service.verifyAccessToken(token);
      expect(payload.sub).toBe('g_456');
      expect(payload.sub_type).toBe('guest');
      expect(payload.premium).toBe(false);
    });

    it('should reject an expired token with UNAUTHENTICATED', async () => {
      const expiredKey = crypto.createPrivateKey(privateKeyPem);
      const pkcs8Pem = expiredKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      const key = await jose.importPKCS8(pkcs8Pem, 'RS256');

      const expiredToken = await new jose.SignJWT({
        sub: 'u_123',
        sub_type: 'user',
        premium: false,
      })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuedAt(Math.floor(Date.now() / 1000) - 2000)
        .setExpirationTime(Math.floor(Date.now() / 1000) - 1000)
        .sign(key);

      await expect(service.verifyAccessToken(expiredToken)).rejects.toThrow(AppException);
      try {
        await service.verifyAccessToken(expiredToken);
      } catch (err: unknown) {
        expect((err as AppException).code).toBe(ErrorCode.UNAUTHENTICATED);
      }
    });

    it('should reject tokens signed with alg: none', async () => {
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({ sub: 'u_hacker', sub_type: 'user', premium: true }),
      ).toString('base64url');
      const unsignedToken = `${header}.${payload}.`;

      await expect(service.verifyAccessToken(unsignedToken)).rejects.toThrow(AppException);
    });

    it('should reject tampered tokens', async () => {
      const token = await service.generateAccessToken({
        sub: 'u_123',
        sub_type: 'user',
        premium: false,
      });

      const parts = token.split('.');
      const tampered = `${parts[0]}.${Buffer.from(JSON.stringify({ sub: 'u_admin' })).toString('base64url')}.${parts[2]}`;

      await expect(service.verifyAccessToken(tampered)).rejects.toThrow(AppException);
    });

    it('should reject token missing sub or sub_type claim', async () => {
      const key = await jose.importPKCS8(
        crypto.createPrivateKey(privateKeyPem).export({ type: 'pkcs8', format: 'pem' }) as string,
        'RS256',
      );

      const invalidClaimToken = await new jose.SignJWT({ premium: false })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setExpirationTime('1h')
        .sign(key);

      await expect(service.verifyAccessToken(invalidClaimToken)).rejects.toThrow(AppException);
    });
  });

  describe('generateRefreshToken & hashRefreshToken', () => {
    it('should generate a 256-bit random token prefixed with rt_', () => {
      const { raw, hash } = service.generateRefreshToken();

      expect(raw.startsWith('rt_')).toBe(true);
      expect(raw.length).toBe(67);
      expect(typeof hash).toBe('string');
      expect(hash.length).toBe(64);

      expect(service.hashRefreshToken(raw)).toBe(hash);
    });

    it('should produce different refresh tokens on each call', () => {
      const t1 = service.generateRefreshToken();
      const t2 = service.generateRefreshToken();

      expect(t1.raw).not.toBe(t2.raw);
      expect(t1.hash).not.toBe(t2.hash);
    });
  });

  describe('getJwks', () => {
    it('should publish public key in standard JWKS format with kid and alg', async () => {
      const jwks = await service.getJwks();

      expect(Array.isArray(jwks.keys)).toBe(true);
      expect(jwks.keys.length).toBeGreaterThanOrEqual(1);

      const key = jwks.keys[0];
      expect(key.kty).toBe('RSA');
      expect(key.kid).toBe(kid);
      expect(key.alg).toBe('RS256');
      expect(key.use).toBe('sig');
      expect(typeof key.n).toBe('string');
      expect(typeof key.e).toBe('string');
    });

    it('should verify tokens against JWKS via standalone jose when using real-newline PEM keys', async () => {
      const token = await service.generateAccessToken({
        sub: 'g_real_nl',
        sub_type: 'guest',
        premium: false,
      });
      const jwks = await service.getJwks();
      const verifier = jose.createLocalJWKSet(jwks);
      const verified = await jose.jwtVerify(token, verifier, { algorithms: ['RS256'] });

      expect(verified.payload.sub).toBe('g_real_nl');
      expect(verified.payload['sub_type']).toBe('guest');
      expect(verified.protectedHeader.kid).toBe(kid);
    });

    it('should normalize escaped-newline ("\\n") single-line keys at startup and verify via standalone jose', async () => {
      const escapedPrivate = privateKeyPem.trim().replace(/\n/g, '\\n');
      const escapedPublic = publicKeyPem.trim().replace(/\n/g, '\\n');
      const escapedConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return escapedPrivate;
          if (key === 'app.jwt.publicKey') return escapedPublic;
          if (key === 'app.jwt.kid') return 'kid-escaped-1';
          if (key === 'app.jwt.accessTokenTtlS') return 900;
          return defaultValue;
        },
      } as unknown as ConfigService;

      const escapedService = new TokenService(escapedConfig);
      const jwks = await escapedService.getJwks();
      const token = await escapedService.generateAccessToken({
        sub: 'u_escaped_1',
        sub_type: 'user',
        premium: true,
      });

      const verifier = jose.createLocalJWKSet(jwks);
      const verified = await jose.jwtVerify(token, verifier, { algorithms: ['RS256'] });

      expect(verified.payload.sub).toBe('u_escaped_1');
      expect(verified.payload['sub_type']).toBe('user');
      expect(verified.payload['premium']).toBe(true);
      expect(verified.protectedHeader.kid).toBe('kid-escaped-1');
    });

    it('should normalize single-line collapsed, quoted, and base64-wrapped PEM keys', async () => {
      const collapsedPrivate = `"${privateKeyPem.replace(/\n/g, '')}"`;
      const collapsedPublic = `'${publicKeyPem.replace(/\n/g, '')}'`;
      const collapsedConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return collapsedPrivate;
          if (key === 'app.jwt.publicKey') return collapsedPublic;
          if (key === 'app.jwt.kid') return 'kid-collapsed-1';
          return defaultValue;
        },
      } as unknown as ConfigService;

      const collapsedService = new TokenService(collapsedConfig);
      const jwks = await collapsedService.getJwks();
      const token = await collapsedService.generateAccessToken({
        sub: 'g_collapsed',
        sub_type: 'guest',
        premium: false,
      });

      const verified = await jose.jwtVerify(token, jose.createLocalJWKSet(jwks), {
        algorithms: ['RS256'],
      });
      expect(verified.payload.sub).toBe('g_collapsed');

      const b64Config = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return Buffer.from(privateKeyPem).toString('base64');
          if (key === 'app.jwt.publicKey') return Buffer.from(publicKeyPem).toString('base64');
          if (key === 'app.jwt.kid') return 'kid-b64-1';
          return defaultValue;
        },
      } as unknown as ConfigService;
      const b64Service = new TokenService(b64Config);
      expect((await b64Service.getJwks()).keys[0].kid).toBe('kid-b64-1');
    });

    it('should fail fast at startup with clear messages on invalid, partial, mismatched, or non-RSA keys', () => {
      const badPublicConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return privateKeyPem;
          if (key === 'app.jwt.publicKey') return 'not-a-valid-public-key';
          return defaultValue;
        },
      } as unknown as ConfigService;
      expect(() => new TokenService(badPublicConfig)).toThrow(/Invalid JWT_PUBLIC_KEY at startup/);

      const badPrivateConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return 'not-a-valid-private-key';
          if (key === 'app.jwt.publicKey') return publicKeyPem;
          return defaultValue;
        },
      } as unknown as ConfigService;
      expect(() => new TokenService(badPrivateConfig)).toThrow(
        /Invalid JWT_PRIVATE_KEY at startup/,
      );

      const partialConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return privateKeyPem;
          if (key === 'app.jwt.publicKey') return '';
          return defaultValue;
        },
      } as unknown as ConfigService;
      expect(() => new TokenService(partialConfig)).toThrow(
        /both JWT_PRIVATE_KEY and JWT_PUBLIC_KEY must be set/,
      );

      const otherPair = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const mismatchedConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return privateKeyPem;
          if (key === 'app.jwt.publicKey') return otherPair.publicKey;
          return defaultValue;
        },
      } as unknown as ConfigService;
      expect(() => new TokenService(mismatchedConfig)).toThrow(/does not match JWT_PRIVATE_KEY/);

      const ecPair = crypto.generateKeyPairSync('ec', {
        namedCurve: 'P-256',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const nonRsaPrivateConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return ecPair.privateKey;
          if (key === 'app.jwt.publicKey') return publicKeyPem;
          return defaultValue;
        },
      } as unknown as ConfigService;
      expect(() => new TokenService(nonRsaPrivateConfig)).toThrow(/Expected RSA key/);

      const nonRsaPublicConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return privateKeyPem;
          if (key === 'app.jwt.publicKey') return ecPair.publicKey;
          return defaultValue;
        },
      } as unknown as ConfigService;
      expect(() => new TokenService(nonRsaPublicConfig)).toThrow(/Expected RSA key/);

      const emptyBodyPemConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.jwt.privateKey') return privateKeyPem;
          if (key === 'app.jwt.publicKey')
            return '-----BEGIN PUBLIC KEY-----\n   \n-----END PUBLIC KEY-----';
          return defaultValue;
        },
      } as unknown as ConfigService;
      expect(() => new TokenService(emptyBodyPemConfig)).toThrow(
        /Invalid JWT_PUBLIC_KEY at startup/,
      );
    });

    it('should refuse to start when NODE_ENV=production and JWT keys are missing', () => {
      const prodMissingKeysConfig = {
        get: (key: string, defaultValue?: unknown) => {
          if (key === 'app.nodeEnv') return 'production';
          if (key === 'app.jwt.privateKey') return '';
          if (key === 'app.jwt.publicKey') return '';
          return defaultValue;
        },
      } as unknown as ConfigService;

      expect(() => new TokenService(prodMissingKeysConfig)).toThrow(
        /required when NODE_ENV=production/i,
      );
    });
  });
});
