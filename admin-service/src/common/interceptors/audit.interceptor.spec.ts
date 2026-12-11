import { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AppException } from '../errors/app.exception';
import { AuditInterceptor } from './audit.interceptor';
import { AuditService } from '../../modules/audit/audit.service';

describe('AuditInterceptor', () => {
  function makeContext(method: string) {
    const req = { method, path: '/admin-api/test', params: {}, query: {}, body: {} };
    const res = { statusCode: 200 };
    return {
      req,
      ctx: {
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => res,
        }),
        getHandler: () => ({}),
        getClass: () => ({}),
      } as unknown as ExecutionContext,
    };
  }

  it('audits write requests and skips plain GET requests', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(undefined),
    } as unknown as Reflector;
    const auditService = {
      recordFromHttp: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<AuditService>;

    const interceptor = new AuditInterceptor(reflector, auditService);
    const handler: CallHandler = { handle: () => of({ ok: true }) };

    const getCtx = makeContext('GET');
    await lastValueFrom(interceptor.intercept(getCtx.ctx, handler));
    expect(auditService.recordFromHttp).not.toHaveBeenCalled();

    const postCtx = makeContext('POST');
    await lastValueFrom(interceptor.intercept(postCtx.ctx, handler));
    expect(auditService.recordFromHttp).toHaveBeenCalledWith(postCtx.req, 200, undefined);
  });

  it('audits GET requests decorated with @AuditRead and errors on writes', async () => {
    const reflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValueOnce({ alwaysAudit: true, targetParam: 'id' })
        .mockReturnValueOnce(undefined),
    } as unknown as Reflector;
    const auditService = {
      recordFromHttp: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<AuditService>;

    const interceptor = new AuditInterceptor(reflector, auditService);

    const readCtx = makeContext('GET');
    await lastValueFrom(interceptor.intercept(readCtx.ctx, { handle: () => of({ ok: true }) }));
    expect(auditService.recordFromHttp).toHaveBeenCalledWith(readCtx.req, 200, 'id');

    const failCtx = makeContext('POST');
    await expect(
      lastValueFrom(
        interceptor.intercept(failCtx.ctx, {
          handle: () => throwError(() => AppException.forbidden('nope')),
        }),
      ),
    ).rejects.toBeInstanceOf(AppException);
    expect(auditService.recordFromHttp).toHaveBeenCalledWith(failCtx.req, 403, undefined);
  });
});
