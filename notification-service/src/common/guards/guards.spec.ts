import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { createServer } from 'node:http';
import * as crypto from 'node:crypto';
import { exportJWK, SignJWT } from 'jose';
import { AppConfig } from '../config/app.config';
import { ErrorCode } from '../errors/error-codes';
import { AppException } from '../errors/app.exception';
import { AdminGuard } from './admin.guard';
import { InternalTokenGuard } from './internal-token.guard';
import { JwtAuthGuard } from './jwt-auth.guard';

describe('Auth & Admin Guards', () => {
  const makeConfig = (jwksUrl = 'http://127.0.0.1:1/jwks.json') =>
    new AppConfig(
      new ConfigService({
        DATABASE_URL: 'postgresql://localhost/db',
        RABBITMQ_URL: 'amqp://localhost',
        IDENTITY_JWKS_URL: jwksUrl,
        INTERNAL_API_TOKEN: 'expected-internal-token-1234',
        JWKS_COOLDOWN_MS: '1000',
      }),
    );

  const makeContext = (
    headers: Record<string, string | undefined>,
    handlerMeta: unknown = undefined,
  ): { ctx: ExecutionContext; req: Record<string, unknown> } => {
    const req: Record<string, unknown> = { headers };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => handlerMeta ?? (() => undefined),
      getClass: () => class DummyController {},
    } as unknown as ExecutionContext;
    return { ctx, req };
  };

  it('InternalTokenGuard validates X-Internal-Token in constant time', () => {
    const guard = new InternalTokenGuard(makeConfig());
    expect(
      guard.canActivate(makeContext({ 'x-internal-token': 'expected-internal-token-1234' }).ctx),
    ).toBe(true);
    expect(() => guard.canActivate(makeContext({}).ctx)).toThrow(AppException);
    expect(() => guard.canActivate(makeContext({ 'x-internal-token': 'wrong' }).ctx)).toThrow(
      AppException,
    );
  });

  it('AdminGuard enforces super_admin role and returns ADMIN_ROLE_REQUIRED on wrong role', () => {
    const reflector = {
      getAllAndOverride: jest.fn(() => ['super_admin']),
    } as unknown as Reflector;
    const guard = new AdminGuard(makeConfig(), reflector);

    const ok = makeContext({
      'x-internal-token': 'expected-internal-token-1234',
      'x-admin-id': 'adm_1',
      'x-admin-role': 'super_admin',
    });
    expect(guard.canActivate(ok.ctx)).toBe(true);
    expect(ok.req.adminActor).toEqual({ admin_id: 'adm_1', role: 'super_admin' });

    const supportCtx = makeContext({
      'x-internal-token': 'expected-internal-token-1234',
      'x-admin-id': 'adm_2',
      'x-admin-role': 'support',
    }).ctx;
    try {
      guard.canActivate(supportCtx);
      throw new Error('Expected AppException');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.ADMIN_ROLE_REQUIRED);
      expect((err as AppException).getStatus()).toBe(403);
    }

    const badTokenCtx = makeContext({
      'x-internal-token': 'bad',
      'x-admin-id': 'adm_1',
      'x-admin-role': 'super_admin',
    }).ctx;
    try {
      guard.canActivate(badTokenCtx);
      throw new Error('Expected AppException');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.UNAUTHENTICATED);
    }
  });

  it('JwtAuthGuard verifies RS256 JWTs for both guests and users', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = await exportJWK(publicKey);
    jwk.kid = 'k1';
    jwk.alg = 'RS256';
    jwk.use = 'sig';

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const guard = new JwtAuthGuard(makeConfig(`http://127.0.0.1:${port}/.well-known/jwks.json`));

      const guestJwt = await new SignJWT({ sub_type: 'guest', premium: false })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setSubject('gst_1')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);

      const guestReq = makeContext({ authorization: `Bearer ${guestJwt}` });
      expect(await guard.canActivate(guestReq.ctx)).toBe(true);
      expect(guestReq.req.subject).toEqual({ sub: 'gst_1', sub_type: 'guest', premium: false });

      await expect(guard.canActivate(makeContext({}).ctx)).rejects.toThrow(AppException);
      await expect(
        guard.canActivate(makeContext({ authorization: 'Bearer invalid.jwt.token' }).ctx),
      ).rejects.toThrow(AppException);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
