import { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { EnvelopeInterceptor } from './envelope.interceptor';

describe('EnvelopeInterceptor', () => {
  const interceptor = new EnvelopeInterceptor();

  it('wraps regular JSON responses in { data, error: null }', async () => {
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({ path: '/health/live' }),
        getResponse: () => ({ statusCode: 200 }),
      }),
    } as unknown as ExecutionContext;
    const next: CallHandler = { handle: () => of({ status: 'ok' }) };

    const result = await lastValueFrom(interceptor.intercept(ctx, next));
    expect(result).toEqual({ data: { status: 'ok' }, error: null });
  });

  it('does not wrap /metrics responses', async () => {
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({ path: '/metrics' }),
        getResponse: () => ({ statusCode: 200 }),
      }),
    } as unknown as ExecutionContext;
    const next: CallHandler = { handle: () => of('# HELP test\n') };

    const result = await lastValueFrom(interceptor.intercept(ctx, next));
    expect(result).toBe('# HELP test\n');
  });
});
