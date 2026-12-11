import { ExecutionContext } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { ErrorCode } from '../errors/error-codes';
import { InternalTokenGuard, constantTimeTokenMatch } from './internal-token.guard';
import { UserOnlyGuard } from './user-only.guard';

function mockContext(req: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('Guards', () => {
  it('UserOnlyGuard allows users and rejects guests with ACCOUNT_REQUIRED', () => {
    const guard = new UserOnlyGuard();

    expect(
      guard.canActivate(mockContext({ subject: { sub: 'u_1', sub_type: 'user', premium: false } })),
    ).toBe(true);

    try {
      guard.canActivate(
        mockContext({ subject: { sub: 'g_1', sub_type: 'guest', premium: false } }),
      );
      fail('Expected ACCOUNT_REQUIRED');
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe(ErrorCode.ACCOUNT_REQUIRED);
    }

    try {
      guard.canActivate(mockContext({}));
      fail('Expected UNAUTHENTICATED');
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe(ErrorCode.UNAUTHENTICATED);
    }
  });

  it('InternalTokenGuard validates X-Internal-Token in constant time', () => {
    const config = { internalApiToken: 'secret-token-value' } as AppConfig;
    const guard = new InternalTokenGuard(config);

    expect(constantTimeTokenMatch('abc', 'abc')).toBe(true);
    expect(constantTimeTokenMatch('abc', 'abd')).toBe(false);

    expect(
      guard.canActivate(mockContext({ headers: { 'x-internal-token': 'secret-token-value' } })),
    ).toBe(true);

    expect(() => guard.canActivate(mockContext({ headers: {} }))).toThrow('X-Internal-Token');
  });
});
