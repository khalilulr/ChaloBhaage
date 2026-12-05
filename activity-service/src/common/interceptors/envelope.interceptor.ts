import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Response } from 'express';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

/** Wraps successful non-204 JSON responses in { data: ..., error: null }. */
@Injectable()
export class EnvelopeInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      map((data) => {
        const res = ctx.switchToHttp().getResponse<Response>();
        if (res.statusCode === 204) {
          return undefined;
        }
        return { data, error: null };
      }),
    );
  }
}
