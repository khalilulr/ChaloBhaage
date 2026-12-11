import { ADMIN_ROLES, AdminRole } from '../../common/types/admin.types';

export const ADMIN_PERMISSIONS = [
  'me:read',
  'overview:read',
  'reviews:read',
  'reviews:decide',
  'reviews:route:read',
  'appeals:read',
  'appeals:decide',
  'users:read',
  'users:unblock-levels',
  'users:adjust-coins',
  'users:grant-premium',
  'users:revoke-premium',
  'config:read',
  'config:write',
  'staff:manage',
  'audit:read',
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

const ROLE_PERMISSION_MATRIX: Record<AdminRole, ReadonlySet<AdminPermission>> = {
  reviewer: new Set<AdminPermission>([
    'me:read',
    'overview:read',
    'reviews:read',
    'reviews:decide',
    'reviews:route:read',
    'appeals:read',
    'appeals:decide',
  ]),
  support: new Set<AdminPermission>([
    'me:read',
    'overview:read',
    'users:read',
    'users:unblock-levels',
    'users:adjust-coins',
  ]),
  config_admin: new Set<AdminPermission>([
    'me:read',
    'overview:read',
    'config:read',
    'config:write',
  ]),
  super_admin: new Set<AdminPermission>(ADMIN_PERMISSIONS),
};

/**
 * Single authoritative role-permission matrix check for all admin endpoints.
 */
export function canAdminPerform(role: AdminRole, permission: AdminPermission): boolean {
  if (!ADMIN_ROLES.includes(role)) {
    return false;
  }
  return ROLE_PERMISSION_MATRIX[role].has(permission);
}
