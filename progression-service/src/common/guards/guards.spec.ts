import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, validateEnv } from '../config/app.config';
import { ErrorCode } from '../errors/error-codes';
import { constantTimeTokenMatch, InternalTokenGuard } from './internal-token.guard';
import { RegisteredUserGuard } from './registered-user.guard';

function makeAppConfig(): AppConfig {
  const env = validateEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'secret-internal-token',
    CONFIG_SERVICE_URL: 'http://localhost:3007',
    VERIFICATION_SERVICE_URL: 'http://localhost:3003',
    WALLET_SERVICE_URL: 'http://localhost:3004',
  });
  return new AppConfig(new ConfigService(env));
}

function mockCtx(req: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('Guards', () => {
  it('InternalTokenGuard validates X-Internal-Token in constant time', () => {
    expect(constantTimeTokenMatch('abc', 'abc')).toBe(true);
    expect(constantTimeTokenMatch('abc', 'abcd')).toBe(false);

    const guard = new InternalTokenGuard(makeAppConfig());
    expect(
      guard.canActivate(mockCtx({ headers: { 'x-internal-token': 'secret-internal-token' } })),
    ).toBe(true);
    expect(() => guard.canActivate(mockCtx({ headers: { 'x-internal-token': 'wrong' } }))).toThrow(
      expect.objectContaining({ code: ErrorCode.UNAUTHENTICATED }),
    );
  });

  it('RegisteredUserGuard rejects guests with ACCOUNT_REQUIRED', () => {
    const guard = new RegisteredUserGuard();
    expect(
      guard.canActivate(mockCtx({ subject: { sub: 'u_1', sub_type: 'user', premium: false } })),
    ).toBe(true);
    expect(() =>
      guard.canActivate(mockCtx({ subject: { sub: 'g_1', sub_type: 'guest', premium: false } })),
    ).toThrow(expect.objectContaining({ code: ErrorCode.ACCOUNT_REQUIRED }));
  });
});
