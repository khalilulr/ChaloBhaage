import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import { Request } from 'express';
import { AppException } from '../errors/app.exception';
import { ErrorCode } from '../errors/error-codes';

@Injectable()
export class InternalTokenGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.get<string>('app.internalApiToken', '');
    if (!expected) {
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Internal API token is not configured.');
    }

    const request = context.switchToHttp().getRequest<Request>();
    const provided = request.headers['x-internal-token'];
    const token = Array.isArray(provided) ? provided[0] : provided;
    if (!token) {
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Missing X-Internal-Token header.');
    }

    const a = Buffer.from(token);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Invalid X-Internal-Token header.');
    }
    return true;
  }
}
