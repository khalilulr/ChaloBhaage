import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { TokenService } from '../../domain/token/token.service';
import { AdminRepository } from '../../repositories/admin.repository';
import { AppException } from '../errors/app.exception';
import { ErrorCode } from '../errors/error-codes';
import { AuthenticatedAdmin } from '../types/admin.types';

@Injectable()
export class AdminJwtAuthGuard implements CanActivate {
  constructor(
    private readonly tokenService: TokenService,
    private readonly adminRepo: AdminRepository,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { admin?: AuthenticatedAdmin }>();
    const authHeader = request.headers['authorization'];

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppException(
        ErrorCode.UNAUTHENTICATED,
        'Missing or malformed Authorization header',
      );
    }

    const token = authHeader.substring(7).trim();
    const payload = await this.tokenService.verifyAccessToken(token);

    const admin = await this.adminRepo.findById(payload.sub);
    if (!admin || !admin.active) {
      throw new AppException(
        ErrorCode.UNAUTHENTICATED,
        'Admin account is inactive or no longer exists',
      );
    }

    request.admin = {
      id: admin.id,
      email: admin.email,
      role: admin.role,
    };

    return true;
  }
}
