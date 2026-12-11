import { SetMetadata } from '@nestjs/common';
import type { AdminPermission } from '../../domain/rbac/role-matrix';

export const REQUIRED_PERMISSION_KEY = 'required_permission';

export const RequirePermission = (permission: AdminPermission) =>
  SetMetadata(REQUIRED_PERMISSION_KEY, permission);
