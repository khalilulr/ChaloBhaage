import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import * as jose from 'jose';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { normalizePemKey } from './pem-key';
import { TokenService } from './token.service';

function makeConfig(overrides: Record<string, string> = {}): AppConfig {
  const map: Record<string, string> = {
    NODE_ENV: 'test',
    ADMIN_JWT_KID: 'admin-test-kid',
    ADMIN_ACCESS_TOKEN_TTL_S: '900',
    ...overrides,
  };
  const cfg = {
    get: <T>(key: string, defaultValue?: T): T =>
      (map[key] !== undefined ? map[key] : defaultValue) as T,
  } as unknown as ConfigService;
  return new AppConfig(cfg);
}

describe('TokenService & PEM key normalization (security)', () => {
  it('signs and verifies RS256 admin JWT with sub, role, type=admin and 15 min TTL', async () => {
    const service = new TokenService(makeConfig());
    const token = await service.generateAccessToken({
      sub: 'adm_01TEST',
      role: 'reviewer',
    });

    const decoded = jose.decodeJwt(token);
    expect(decoded.sub).toBe('adm_01TEST');
    expect(decoded['role']).toBe('reviewer');
    expect(decoded['type']).toBe('admin');
    expect((decoded.exp ?? 0) - (decoded.iat ?? 0)).toBe(900);

    const verified = await service.verifyAccessToken(token);
    expect(verified).toEqual({
      sub: 'adm_01TEST',
      role: 'reviewer',
      type: 'admin',
    });

    const jwks = await service.getJwks();
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0].alg).toBe('RS256');
    expect(jwks.keys[0].kid).toBe('admin-test-kid');
    expect(jwks.keys[0].use).toBe('sig');
  });

  it('rejects expired token, tampered signature, and wrong signing key', async () => {
    const pairA = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const pairB = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const serviceA = new TokenService(
      makeConfig({
        ADMIN_JWT_PRIVATE_KEY: pairA.privateKey,
        ADMIN_JWT_PUBLIC_KEY: pairA.publicKey,
      }),
    );

    // Expired token
    const privA = await jose.importPKCS8(pairA.privateKey, 'RS256');
    const expiredJwt = await new jose.SignJWT({ sub: 'adm_1', role: 'super_admin', type: 'admin' })
      .setProtectedHeader({ alg: 'RS256', kid: 'admin-test-kid', typ: 'JWT' })
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(privA);
    await expect(serviceA.verifyAccessToken(expiredJwt)).rejects.toBeInstanceOf(AppException);

    // Tampered token payload
    const valid = await serviceA.generateAccessToken({ sub: 'adm_1', role: 'reviewer' });
    const [h, , s] = valid.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ sub: 'adm_1', role: 'super_admin', type: 'admin' }),
    ).toString('base64url');
    await expect(serviceA.verifyAccessToken(`${h}.${tamperedPayload}.${s}`)).rejects.toBeInstanceOf(
      AppException,
    );

    // Wrong key (user or foreign service keypair)
    const privB = await jose.importPKCS8(pairB.privateKey, 'RS256');
    const foreignJwt = await new jose.SignJWT({ sub: 'u_123', sub_type: 'user', premium: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(privB);
    await expect(serviceA.verifyAccessToken(foreignJwt)).rejects.toBeInstanceOf(AppException);
  });

  it('rejects malformed claims, missing sub, invalid role, sub_type user, and alg:none', async () => {
    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const service = new TokenService(
      makeConfig({
        ADMIN_JWT_PRIVATE_KEY: pair.privateKey,
        ADMIN_JWT_PUBLIC_KEY: pair.publicKey,
      }),
    );
    const priv = await jose.importPKCS8(pair.privateKey, 'RS256');

    const userClaimJwt = await new jose.SignJWT({
      sub: 'u_123',
      sub_type: 'user',
      type: 'admin',
      role: 'super_admin',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'admin-test-kid', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(priv);
    await expect(service.verifyAccessToken(userClaimJwt)).rejects.toBeInstanceOf(AppException);

    const invalidRoleJwt = await new jose.SignJWT({
      sub: 'adm_1',
      type: 'admin',
      role: 'unknown_role',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'admin-test-kid', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(priv);
    await expect(service.verifyAccessToken(invalidRoleJwt)).rejects.toBeInstanceOf(AppException);

    const missingSubJwt = await new jose.SignJWT({
      type: 'admin',
      role: 'reviewer',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'admin-test-kid', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(priv);
    await expect(service.verifyAccessToken(missingSubJwt)).rejects.toBeInstanceOf(AppException);

    const wrongTypeJwt = await new jose.SignJWT({
      sub: 'adm_1',
      type: 'service',
      role: 'reviewer',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'admin-test-kid', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(priv);
    await expect(service.verifyAccessToken(wrongTypeJwt)).rejects.toBeInstanceOf(AppException);

    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: 'adm_1', role: 'super_admin', type: 'admin' }),
    ).toString('base64url');
    await expect(service.verifyAccessToken(`${header}.${payload}.`)).rejects.toBeInstanceOf(
      AppException,
    );
  });

  it('validates startup key configurations and PEM formats', () => {
    const pairA = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const pairB = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const ecPair = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    expect(() => new TokenService(makeConfig({ NODE_ENV: 'production' }))).toThrow(
      /required in production/,
    );
    expect(() => new TokenService(makeConfig({ ADMIN_JWT_PRIVATE_KEY: pairA.privateKey }))).toThrow(
      /both ADMIN_JWT_PRIVATE_KEY and ADMIN_JWT_PUBLIC_KEY/,
    );
    expect(
      () =>
        new TokenService(
          makeConfig({
            ADMIN_JWT_PRIVATE_KEY: pairA.privateKey,
            ADMIN_JWT_PUBLIC_KEY: pairB.publicKey,
          }),
        ),
    ).toThrow(/does not match/);
    expect(
      () =>
        new TokenService(
          makeConfig({
            ADMIN_JWT_PRIVATE_KEY: 'not-a-pem',
            ADMIN_JWT_PUBLIC_KEY: pairA.publicKey,
          }),
        ),
    ).toThrow(/Invalid ADMIN_JWT_PRIVATE_KEY/);
    expect(
      () =>
        new TokenService(
          makeConfig({
            ADMIN_JWT_PRIVATE_KEY: pairA.privateKey,
            ADMIN_JWT_PUBLIC_KEY: 'not-a-pem',
          }),
        ),
    ).toThrow(/Invalid ADMIN_JWT_PUBLIC_KEY/);
    expect(
      () =>
        new TokenService(
          makeConfig({
            ADMIN_JWT_PRIVATE_KEY: ecPair.privateKey,
            ADMIN_JWT_PUBLIC_KEY: ecPair.publicKey,
          }),
        ),
    ).toThrow(/Expected RSA key/);
    expect(
      () =>
        new TokenService(
          makeConfig({
            ADMIN_JWT_PRIVATE_KEY: pairA.privateKey,
            ADMIN_JWT_PUBLIC_KEY: ecPair.publicKey,
          }),
        ),
    ).toThrow(/Expected RSA key/);

    // normalizePemKey formats: empty, single/double quoted escaped \n, base64, non-PEM base64, empty-body
    expect(normalizePemKey('   ')).toBe('');
    const quotedEscaped = `"${pairA.publicKey.replace(/\n/g, '\\n')}"`;
    expect(normalizePemKey(quotedEscaped)).toContain('-----BEGIN PUBLIC KEY-----');
    const singleQuoted = `'${pairA.publicKey}'`;
    expect(normalizePemKey(singleQuoted)).toContain('-----BEGIN PUBLIC KEY-----');
    const b64 = Buffer.from(pairA.publicKey, 'utf8').toString('base64');
    expect(normalizePemKey(b64)).toContain('-----BEGIN PUBLIC KEY-----');
    expect(normalizePemKey('YWJjZGVm')).toBe('YWJjZGVm');
    expect(normalizePemKey('-----BEGIN PUBLIC KEY-----\n   \n-----END PUBLIC KEY-----')).toContain(
      '-----BEGIN PUBLIC KEY-----',
    );
    expect(normalizePemKey('-----BEGIN PUBLIC KEY----------END PUBLIC KEY-----')).toContain(
      '-----BEGIN PUBLIC KEY-----',
    );
  });

  it('generates high-entropy refresh tokens and deterministic sha256 hashes', () => {
    const service = new TokenService(makeConfig());
    const t1 = service.generateRefreshToken();
    const t2 = service.generateRefreshToken();
    expect(t1.raw).toMatch(/^art_[a-f0-9]{64}$/);
    expect(t1.raw).not.toBe(t2.raw);
    expect(service.hashRefreshToken(t1.raw)).toBe(t1.hash);
  });
});
