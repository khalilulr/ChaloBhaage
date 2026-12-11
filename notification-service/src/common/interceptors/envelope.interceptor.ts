import {
  CallHandler,
  ExecutionContext,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

@Injectable()
export class EnvelopeInterceptor<T> implements NestInterceptor<
  T,
  { data: T; error: null } | undefined
> {
  intercept(
    context: ExecutionContext,
    next: CallHandler<T>,
  ): Observable<{ data: T; error: null } | undefined> {
    const res = context.switchToHttp().getResponse<{ statusCode?: number }>();
    return next.handle().pipe(
      map((data) => {
        if (res?.statusCode === HttpStatus.NO_CONTENT) {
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
