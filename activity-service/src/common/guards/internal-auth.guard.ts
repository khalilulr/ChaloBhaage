import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { timingSafeEqual } from 'crypto';
import { AppConfig } from '../config/app.config';

/** Guards internal service-to-service endpoints with a shared token. */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const provided = request.headers['x-internal-token'];

    if (typeof provided !== 'string') {
      throw new UnauthorizedException('Missing X-Internal-Token header.');
    }

    const expected = this.config.internalApiToken;

    // Constant-time comparison to prevent timing attacks
    const a = Buffer.from(provided.padEnd(expected.length));
    const b = Buffer.from(expected);
    const safe = a.length === b.length && timingSafeEqual(a, b);

    if (!safe) {
      throw new UnauthorizedException('Invalid X-Internal-Token.');
    }

    return true;
  }
}
