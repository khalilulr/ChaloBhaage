import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import * as jose from 'jose';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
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

describe('TokenService', () => {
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

  it('refuses user JWT signed by identity-service keypair', async () => {
    const adminService = new TokenService(makeConfig());
    const userPair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const priv = await jose.importPKCS8(userPair.privateKey, 'RS256');
    const userJwt = await new jose.SignJWT({ sub: 'u_123', sub_type: 'user', premium: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(priv);

    await expect(adminService.verifyAccessToken(userJwt)).rejects.toBeInstanceOf(AppException);
  });

  it('refuses token with user sub_type claim even if signed by admin key', async () => {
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
    const forged = await new jose.SignJWT({
      sub: 'u_123',
      sub_type: 'user',
      type: 'admin',
      role: 'super_admin',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'admin-test-kid', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(priv);

    await expect(service.verifyAccessToken(forged)).rejects.toBeInstanceOf(AppException);
  });

  it('refuses alg:none tokens', async () => {
    const service = new TokenService(makeConfig());
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: 'adm_1', role: 'super_admin', type: 'admin' }),
    ).toString('base64url');
    await expect(service.verifyAccessToken(`${header}.${payload}.`)).rejects.toBeInstanceOf(
      AppException,
    );
  });

  it('rejects mismatched keypair at startup', () => {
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

    expect(
      () =>
        new TokenService(
          makeConfig({
            ADMIN_JWT_PRIVATE_KEY: pairA.privateKey,
            ADMIN_JWT_PUBLIC_KEY: pairB.publicKey,
          }),
        ),
    ).toThrow(/does not match/);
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
