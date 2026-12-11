import { ExecutionContext } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { InternalTokenGuard } from './internal-token.guard';

function mockCtx(token?: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers: token ? { 'x-internal-token': token } : {} }),
    }),
  } as unknown as ExecutionContext;
}

describe('InternalTokenGuard', () => {
  const guard = new InternalTokenGuard({ internalApiToken: 'top-secret' } as AppConfig);

  it('allows valid internal token and rejects missing/wrong tokens', () => {
    expect(guard.canActivate(mockCtx('top-secret'))).toBe(true);
    expect(() => guard.canActivate(mockCtx())).toThrow(/internal token/i);
    expect(() => guard.canActivate(mockCtx('wrong'))).toThrow(/internal token/i);
  });
});
