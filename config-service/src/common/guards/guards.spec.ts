import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppConfig } from '../config/app.config';
import { AppException } from '../errors/app.exception';
import { ErrorCode } from '../errors/error-codes';
import { AdminGuard } from './admin.guard';
import { InternalTokenGuard } from './internal-token.guard';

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

describe('Config Service Guards', () => {
  const mockConfig = {
    internalApiToken: 'secret-internal-token',
  } as unknown as AppConfig;

  it('InternalTokenGuard accepts matching token and rejects missing/wrong token with 401', () => {
    const guard = new InternalTokenGuard(mockConfig);
    expect(guard.canActivate(makeContext({ 'x-internal-token': 'secret-internal-token' }))).toBe(
      true,
    );

    try {
      guard.canActivate(makeContext({}));
      fail('Expected AppException');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.UNAUTHENTICATED);
      expect((err as AppException).getStatus()).toBe(401);
    }

    try {
      guard.canActivate(makeContext({ 'x-internal-token': 'wrong-token' }));
      fail('Expected AppException');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.UNAUTHENTICATED);
      expect((err as AppException).getStatus()).toBe(401);
    }
  });

  it('AdminGuard permits config_admin and super_admin, rejects missing headers with 401, and rejects other roles with 403 ADMIN_ROLE_REQUIRED', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(['config_admin', 'super_admin']),
    } as unknown as Reflector;
    const guard = new AdminGuard(mockConfig, reflector);

    expect(
      guard.canActivate(
        makeContext({
          'x-internal-token': 'secret-internal-token',
          'x-admin-id': 'adm_1',
          'x-admin-role': 'config_admin',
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

    for (const missingHeaders of [
      { 'x-admin-id': 'adm_1', 'x-admin-role': 'config_admin' },
      { 'x-internal-token': 'secret-internal-token', 'x-admin-role': 'config_admin' },
      { 'x-internal-token': 'secret-internal-token', 'x-admin-id': 'adm_1' },
    ]) {
      try {
        guard.canActivate(makeContext(missingHeaders));
        fail('Expected 401 AppException');
      } catch (err) {
        expect(err).toBeInstanceOf(AppException);
        expect((err as AppException).code).toBe(ErrorCode.UNAUTHENTICATED);
        expect((err as AppException).getStatus()).toBe(401);
      }
    }

    for (const disallowedRole of ['support', 'reviewer', 'user', 'unknown']) {
      try {
        guard.canActivate(
          makeContext({
            'x-internal-token': 'secret-internal-token',
            'x-admin-id': 'adm_3',
            'x-admin-role': disallowedRole,
          }),
        );
        fail('Expected 403 AppException');
      } catch (err) {
        expect(err).toBeInstanceOf(AppException);
        expect((err as AppException).code).toBe(ErrorCode.ADMIN_ROLE_REQUIRED);
        expect((err as AppException).getStatus()).toBe(403);
      }
    }
  });
});
