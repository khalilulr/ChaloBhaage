import * as crypto from 'crypto';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { AppConfig } from '../config/app.config';
import { AppException } from '../errors/app.exception';

/**
 * Authenticates service-to-service callers via X-Internal-Token using constant-time comparison.
 * Never accepts user/guest bearer JWTs.
 */
@Injectable()
export class InternalTokenGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const header = request.headers['x-internal-token'];
    const token = typeof header === 'string' ? header : '';

    if (!token || !constantTimeEquals(token, this.config.internalApiToken)) {
      throw AppException.unauthorized('Missing or invalid internal token.');
    }
    return true;
  }
}

export function constantTimeEquals(provided: string, expected: string): boolean {
  const hashProvided = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const hashExpected = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(hashProvided, hashExpected) && provided.length === expected.length;
}
