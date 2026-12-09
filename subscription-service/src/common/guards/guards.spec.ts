import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppConfig } from '../config/app.config';
import { AppException } from '../errors/app.exception';
import { ErrorCode } from '../errors/error-codes';
import { AdminGuard } from './admin.guard';
import { InternalTokenGuard } from './internal-token.guard';
import { JwtAuthGuard } from './jwt-auth.guard';

function makeContext(headers: Record<string, string | undefined>): ExecutionContext {
  const req = { headers };
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
    getHandler: () => () => undefined,
    getClass: () => class Dummy {},
  } as unknown as ExecutionContext;
}

describe('Subscription Guards & Role Matrix', () => {
  const mockConfig = {
    internalApiToken: 'secret-internal-token',
    identityJwksUrl: 'http://localhost:3001/.well-known/jwks.json',
    jwksCooldownMs: 30000,
  } as unknown as AppConfig;

  it('InternalTokenGuard accepts matching token and rejects missing/wrong token', () => {
    const guard = new InternalTokenGuard(mockConfig);
    expect(guard.canActivate(makeContext({ 'x-internal-token': 'secret-internal-token' }))).toBe(
      true,
    );
    expect(() => guard.canActivate(makeContext({}))).toThrow(AppException);
    expect(() => guard.canActivate(makeContext({ 'x-internal-token': 'wrong' }))).toThrow(
      AppException,
    );
  });

  it('AdminGuard enforces X-Internal-Token, X-Admin-Id, and role matrix (support & super_admin)', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(['support', 'super_admin']),
    } as unknown as Reflector;
    const guard = new AdminGuard(mockConfig, reflector);

    expect(
      guard.canActivate(
        makeContext({
          'x-internal-token': 'secret-internal-token',
          'x-admin-id': 'adm_1',
          'x-admin-role': 'support',
        }),
      ),
    ).toBe(true);

    expect(
      guard.canActivate(
        makeContext({
          'x-internal-token': 'secret-internal-token',
          'x-admin-id': 'adm_2',
          'x-admin-role': 'super_admin',
        }),
      ),
    ).toBe(true);

    // Wrong role -> ADMIN_ROLE_REQUIRED (403)
    try {
      guard.canActivate(
        makeContext({
          'x-internal-token': 'secret-internal-token',
          'x-admin-id': 'adm_3',
          'x-admin-role': 'viewer',
        }),
      );
      fail('Expected ADMIN_ROLE_REQUIRED');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.ADMIN_ROLE_REQUIRED);
      expect((err as AppException).getStatus()).toBe(403);
    }

    // Missing admin id -> ADMIN_ROLE_REQUIRED (403)
    expect(() =>
      guard.canActivate(
        makeContext({
          'x-internal-token': 'secret-internal-token',
          'x-admin-role': 'super_admin',
        }),
      ),
    ).toThrow(AppException);

    // Super-admin-only route rejects support with ADMIN_ROLE_REQUIRED
    (reflector.getAllAndOverride as jest.Mock).mockReturnValueOnce(['super_admin']);
    try {
      guard.canActivate(
        makeContext({
          'x-internal-token': 'secret-internal-token',
          'x-admin-id': 'adm_1',
          'x-admin-role': 'support',
        }),
      );
      fail('Expected ADMIN_ROLE_REQUIRED');
    } catch (err) {
      expect((err as AppException).code).toBe(ErrorCode.ADMIN_ROLE_REQUIRED);
    }
  });

  it('JwtAuthGuard rejects missing or malformed Bearer header', async () => {
    const guard = new JwtAuthGuard(mockConfig);
    await expect(guard.canActivate(makeContext({}))).rejects.toThrow(AppException);
    await expect(guard.canActivate(makeContext({ authorization: 'Basic abc' }))).rejects.toThrow(
      AppException,
    );
  });
});
