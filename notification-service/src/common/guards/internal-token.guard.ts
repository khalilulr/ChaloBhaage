import * as crypto from 'crypto';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { AppException } from '../errors/app.exception';

export function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const digestA = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

@Injectable()
export class InternalTokenGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
    }>();
    const raw = req.headers['x-internal-token'];
    const token = Array.isArray(raw) ? raw[0] : raw;

    if (!token || !constantTimeTokenMatch(token, this.config.internalApiToken)) {
      throw AppException.unauthenticated('Missing or invalid X-Internal-Token.');
    }
    return true;
  }
}
