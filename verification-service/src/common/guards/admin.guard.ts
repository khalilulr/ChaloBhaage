import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { AppConfig } from '../config/app.config';
import { ADMIN_ROLES_KEY, AdminRole } from '../decorators/admin-roles.decorator';
import { AppException } from '../errors/app.exception';
import { constantTimeEquals } from './internal-token.guard';

export interface AdminContext {
  id: string;
  role: AdminRole;
}

const VALID_ROLES = new Set<AdminRole>(['reviewer', 'support', 'super_admin']);

/**
 * Guards /admin routes with X-Internal-Token, X-Admin-Id, and X-Admin-Role.
 * Role matrix: super_admin may do everything; specific routes restrict reviewer/support.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly config: AppConfig,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request & { admin?: AdminContext }>();
    const tokenHeader = request.headers['x-internal-token'];
    const token = typeof tokenHeader === 'string' ? tokenHeader : '';

    if (!token || !constantTimeEquals(token, this.config.internalApiToken)) {
      throw AppException.unauthenticated('Missing or invalid internal token.');
    }

    const adminIdHeader = request.headers['x-admin-id'];
    const roleHeader = request.headers['x-admin-role'];

    const adminId = typeof adminIdHeader === 'string' ? adminIdHeader.trim() : '';
    const role = typeof roleHeader === 'string' ? (roleHeader.trim() as AdminRole) : undefined;

    if (!adminId || !role || !VALID_ROLES.has(role)) {
      throw AppException.adminRoleRequired('Valid X-Admin-Id and X-Admin-Role are required.');
    }

    const requiredRoles = this.reflector.getAllAndOverride<AdminRole[] | undefined>(
      ADMIN_ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (
      requiredRoles &&
      requiredRoles.length > 0 &&
      role !== 'super_admin' &&
      !requiredRoles.includes(role)
    ) {
      throw AppException.adminRoleRequired(`Role ${role} is not permitted for this operation.`);
    }

    request.admin = { id: adminId, role };
    return true;
  }
}
