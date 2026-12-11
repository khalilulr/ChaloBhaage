import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Response } from 'express';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

@Injectable()
export class EnvelopeInterceptor<T> implements NestInterceptor<T, { data: T; error: null } | void> {
  intercept(
    ctx: ExecutionContext,
    next: CallHandler<T>,
  ): Observable<{ data: T; error: null } | void> {
    return next.handle().pipe(
      map((data) => {
        const res = ctx.switchToHttp().getResponse<Response>();
        if (res.statusCode === 204) {
          return undefined;
        }
        return {
          data: data === undefined ? (null as unknown as T) : data,
          error: null,
        };
      }),
    );
  }
}
