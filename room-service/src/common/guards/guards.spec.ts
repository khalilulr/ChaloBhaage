import { ExecutionContext } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { ErrorCode } from '../errors/error-codes';
import { InternalTokenGuard, constantTimeTokenMatch } from './internal-token.guard';
import { UserOnlyGuard } from './user-only.guard';

function mockContext(headers: Record<string, string>, subject?: unknown): ExecutionContext {
  const req = { headers, subject };
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('guards', () => {
  it('constantTimeTokenMatch verifies exact tokens in constant time', () => {
    expect(constantTimeTokenMatch('secret-123', 'secret-123')).toBe(true);
    expect(constantTimeTokenMatch('secret-123', 'secret-124')).toBe(false);
    expect(constantTimeTokenMatch('short', 'much-longer-secret')).toBe(false);
  });

  it('InternalTokenGuard rejects missing or wrong X-Internal-Token', () => {
    const guard = new InternalTokenGuard({
      internalApiToken: 'expected-token',
    } as unknown as AppConfig);

    expect(guard.canActivate(mockContext({ 'x-internal-token': 'expected-token' }))).toBe(true);
    expect(() => guard.canActivate(mockContext({}))).toThrow();
    expect(() => guard.canActivate(mockContext({ 'x-internal-token': 'wrong' }))).toThrow();
  });

  it('UserOnlyGuard allows user subjects and rejects guests with ACCOUNT_REQUIRED', () => {
    const guard = new UserOnlyGuard();
    expect(
      guard.canActivate(mockContext({}, { sub: 'u_1', sub_type: 'user', premium: false })),
    ).toBe(true);

    try {
      guard.canActivate(mockContext({}, { sub: 'g_1', sub_type: 'guest', premium: false }));
      fail('Expected AppException');
    } catch (err: unknown) {
      expect((err as { code: ErrorCode }).code).toBe(ErrorCode.ACCOUNT_REQUIRED);
    }
  });
});
