import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppConfig } from '../config/app.config';
import { AdminGuard } from './admin.guard';

function mockExecutionContext(headers: Record<string, string | undefined>): ExecutionContext {
  const req: Record<string, unknown> = { headers };
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
}

describe('AdminGuard', () => {
  const appConfig = { internalApiToken: 'secret-internal' } as unknown as AppConfig;

  it('rejects missing or invalid X-Internal-Token', () => {
    const reflector = new Reflector();
    const guard = new AdminGuard(appConfig, reflector);

    expect(() =>
      guard.canActivate(
        mockExecutionContext({ 'x-admin-id': 'adm_1', 'x-admin-role': 'reviewer' }),
      ),
    ).toThrow(/internal token/i);

    expect(() =>
      guard.canActivate(
        mockExecutionContext({
          'x-internal-token': 'wrong',
          'x-admin-id': 'adm_1',
          'x-admin-role': 'reviewer',
        }),
      ),
    ).toThrow(/internal token/i);
  });

  it('enforces admin roles and allows super_admin anywhere', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(['reviewer']),
    } as unknown as Reflector;
    const guard = new AdminGuard(appConfig, reflector);

    expect(() =>
      guard.canActivate(
        mockExecutionContext({
          'x-internal-token': 'secret-internal',
          'x-admin-id': 'adm_1',
          'x-admin-role': 'support',
        }),
      ),
    ).toThrow(/not permitted/i);

    expect(
      guard.canActivate(
        mockExecutionContext({
          'x-internal-token': 'secret-internal',
          'x-admin-id': 'adm_1',
          'x-admin-role': 'super_admin',
        }),
      ),
    ).toBe(true);
  });
});
