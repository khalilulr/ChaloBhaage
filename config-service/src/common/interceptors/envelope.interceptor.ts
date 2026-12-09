import {
  CallHandler,
  ExecutionContext,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Response } from 'express';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

@Injectable()
export class EnvelopeInterceptor<T> implements NestInterceptor<T, { data: T; error: null } | void> {
  intercept(
    context: ExecutionContext,
    next: CallHandler<T>,
  ): Observable<{ data: T; error: null } | void> {
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      map((data) => {
        if (res.statusCode === HttpStatus.NOT_MODIFIED || res.headersSent) {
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
