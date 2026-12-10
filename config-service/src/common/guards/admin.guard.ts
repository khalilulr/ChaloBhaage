import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppConfig } from '../config/app.config';
import { ADMIN_ROLES_KEY, ConfigAdminRole } from '../decorators/admin-roles.decorator';
import { AppException } from '../errors/app.exception';
import { constantTimeTokenMatch } from './internal-token.guard';

const ALLOWED_ROLES = new Set<string>(['config_admin', 'super_admin']);

export interface AdminActor {
  admin_id: string;
  role: ConfigAdminRole;
}

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly config: AppConfig,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      adminActor?: AdminActor;
    }>();

    const rawToken = req.headers['x-internal-token'];
    const token = Array.isArray(rawToken) ? rawToken[0] : rawToken;
    if (!token || !constantTimeTokenMatch(token, this.config.internalApiToken)) {
      throw AppException.unauthenticated('Missing or invalid X-Internal-Token.');
    }

    const rawId = req.headers['x-admin-id'];
    const adminId = (Array.isArray(rawId) ? rawId[0] : rawId)?.trim();
    const rawRole = req.headers['x-admin-role'];
    const role = (Array.isArray(rawRole) ? rawRole[0] : rawRole)?.trim();

    if (!adminId || !role) {
      throw AppException.unauthenticated('X-Admin-Id and X-Admin-Role headers are required.');
    }

    if (!ALLOWED_ROLES.has(role)) {
      throw AppException.adminRoleRequired(`Role ${role} is not permitted for config admin.`);
    }

    const requiredRoles = this.reflector.getAllAndOverride<ConfigAdminRole[]>(ADMIN_ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (
      requiredRoles &&
      requiredRoles.length > 0 &&
      !requiredRoles.includes(role as ConfigAdminRole)
    ) {
      throw AppException.adminRoleRequired(`Role ${role} is not permitted for this action.`);
    }

    req.adminActor = { admin_id: adminId, role: role as ConfigAdminRole };
    return true;
  }
}
