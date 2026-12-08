import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { TokenService } from '../../domain/token/token.service';
import { AppException } from '../errors/app.exception';
import { ErrorCode } from '../errors/error-codes';
import { RequestSubject } from '../types/auth.types';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly tokenService: TokenService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { subject?: RequestSubject }>();
    const authHeader = request.headers['authorization'];

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppException(
        ErrorCode.UNAUTHENTICATED,
        'Missing or malformed Authorization header',
      );
    }

    const token = authHeader.substring(7).trim();
    const payload = await this.tokenService.verifyAccessToken(token);

    request.subject = {
      id: payload.sub,
      type: payload.sub_type,
      premium: payload.premium,
    };

    return true;
  }
}
