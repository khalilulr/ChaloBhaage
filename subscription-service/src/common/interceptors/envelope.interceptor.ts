import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

@Injectable()
export class EnvelopeInterceptor<T> implements NestInterceptor<T, { data: T; error: null }> {
  intercept(
    _context: ExecutionContext,
    next: CallHandler<T>,
  ): Observable<{ data: T; error: null }> {
    return next.handle().pipe(
      map((data) => ({
        data: data === undefined ? (null as unknown as T) : data,
        error: null,
      })),
    );
  }
}
