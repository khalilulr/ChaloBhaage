import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { Response } from 'express';

@Injectable()
export class EnvelopeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse<Response>();

    return next.handle().pipe(
      map((data) => {
        // If 204 No Content or no data, do not wrap
        if (res.statusCode === 204 || data === undefined) {
          return data;
        }

        // If data is already enveloped (e.g. { data: ..., error: null }), pass through
        if (data !== null && typeof data === 'object' && 'data' in data && 'error' in data) {
          return data;
        }

        return {
          data,
          error: null,
        };
      }),
    );
  }
}
