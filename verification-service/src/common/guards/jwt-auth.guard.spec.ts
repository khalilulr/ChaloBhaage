import { ExecutionContext } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { JwtAuthGuard } from './jwt-auth.guard';

function mockJwtCtx(authHeader?: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers: authHeader ? { authorization: authHeader } : {} }),
    }),
  } as unknown as ExecutionContext;
}

describe('JwtAuthGuard', () => {
  const guard = new JwtAuthGuard({
    identityJwksUrl: 'http://localhost:3001/.well-known/jwks.json',
    jwksCooldownMs: 30_000,
  } as AppConfig);

  it('rejects missing or empty bearer headers', async () => {
    await expect(guard.canActivate(mockJwtCtx())).rejects.toThrow(/Authorization/i);
    await expect(guard.canActivate(mockJwtCtx('Bearer   '))).rejects.toThrow(
      /Missing bearer token/i,
    );
  });
});
