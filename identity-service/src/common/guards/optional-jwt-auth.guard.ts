import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { TokenService } from '../../domain/token/token.service';
import { RequestSubject } from '../types/auth.types';

@Injectable()
export class OptionalJwtAuthGuard implements CanActivate {
  constructor(private readonly tokenService: TokenService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<Request & { subject?: RequestSubject | null }>();
    const authHeader = request.headers['authorization'];

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      request.subject = null;
      return true;
    }

    const token = authHeader.substring(7).trim();
    if (!token) {
      request.subject = null;
      return true;
    }

    // If an Authorization header was provided, it must be valid
    const payload = await this.tokenService.verifyAccessToken(token);
    request.subject = {
      id: payload.sub,
      type: payload.sub_type,
      premium: payload.premium,
    };

    return true;
  }
}
