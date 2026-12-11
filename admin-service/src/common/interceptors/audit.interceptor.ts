import {
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Response } from 'express';
import { Observable, from, throwError } from 'rxjs';
import { catchError, mergeMap } from 'rxjs/operators';
import { AUDIT_ACTION_KEY, AuditMetadata } from '../decorators/audit.decorator';
import { AuditedRequest, AuditService } from '../../modules/audit/audit.service';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly auditService: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<AuditedRequest>();
    const res = http.getResponse<Response>();

    const auditMeta = this.reflector.getAllAndOverride<AuditMetadata | undefined>(
      AUDIT_ACTION_KEY,
      [context.getHandler(), context.getClass()],
    );

    const isWrite = WRITE_METHODS.has(req.method.toUpperCase());
    const shouldAudit = isWrite || Boolean(auditMeta?.alwaysAudit);

    if (!shouldAudit) {
      return next.handle();
    }

    return next.handle().pipe(
      mergeMap((data) =>
        from(this.auditService.recordFromHttp(req, res.statusCode, auditMeta?.targetParam)).pipe(
          mergeMap(() => [data]),
        ),
      ),
      catchError((err: unknown) => {
        const status =
          err instanceof HttpException ? err.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
        return from(this.auditService.recordFromHttp(req, status, auditMeta?.targetParam)).pipe(
          mergeMap(() => throwError(() => err)),
        );
      }),
    );
  }
}
