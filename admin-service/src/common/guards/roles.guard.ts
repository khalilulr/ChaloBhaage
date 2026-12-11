import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuditService, AuditedRequest } from '../../modules/audit/audit.service';
import { canAdminPerform, AdminPermission } from '../../domain/rbac/role-matrix';
import { AUDIT_ACTION_KEY, AuditMetadata } from '../decorators/audit.decorator';
import { REQUIRED_PERMISSION_KEY } from '../decorators/require-permission.decorator';
import { AppException } from '../errors/app.exception';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auditService: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredPermission = this.reflector.getAllAndOverride<AdminPermission | undefined>(
      REQUIRED_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredPermission) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuditedRequest>();
    const admin = request.admin;
    if (!admin) {
      throw AppException.unauthenticated();
    }

    if (!canAdminPerform(admin.role, requiredPermission)) {
      const auditMeta = this.reflector.getAllAndOverride<AuditMetadata | undefined>(
        AUDIT_ACTION_KEY,
        [context.getHandler(), context.getClass()],
      );
      if (WRITE_METHODS.has(request.method.toUpperCase()) || auditMeta?.alwaysAudit) {
        await this.auditService.recordFromHttp(request, 403, auditMeta?.targetParam);
      }
      throw AppException.forbidden(
        `Role '${admin.role}' is not permitted to perform '${requiredPermission}'`,
      );
    }

    return true;
  }
}
