import { ADMIN_ROLES, AdminRole } from '../../common/types/admin.types';
import { ADMIN_PERMISSIONS, AdminPermission, canAdminPerform } from './role-matrix';

const EXPECTED_MATRIX: Record<AdminRole, Record<AdminPermission, boolean>> = {
  reviewer: {
    'me:read': true,
    'overview:read': true,
    'reviews:read': true,
    'reviews:decide': true,
    'reviews:route:read': true,
    'appeals:read': true,
    'appeals:decide': true,
    'users:read': false,
    'users:unblock-levels': false,
    'users:adjust-coins': false,
    'users:grant-premium': false,
    'users:revoke-premium': false,
    'config:read': false,
    'config:write': false,
    'staff:manage': false,
    'audit:read': false,
  },
  support: {
    'me:read': true,
    'overview:read': true,
    'reviews:read': false,
    'reviews:decide': false,
    'reviews:route:read': false,
    'appeals:read': false,
    'appeals:decide': false,
    'users:read': true,
    'users:unblock-levels': true,
    'users:adjust-coins': true,
    'users:grant-premium': false,
    'users:revoke-premium': false,
    'config:read': false,
    'config:write': false,
    'staff:manage': false,
    'audit:read': false,
  },
  config_admin: {
    'me:read': true,
    'overview:read': true,
    'reviews:read': false,
    'reviews:decide': false,
    'reviews:route:read': false,
    'appeals:read': false,
    'appeals:decide': false,
    'users:read': false,
    'users:unblock-levels': false,
    'users:adjust-coins': false,
    'users:grant-premium': false,
    'users:revoke-premium': false,
    'config:read': true,
    'config:write': true,
    'staff:manage': false,
    'audit:read': false,
  },
  super_admin: {
    'me:read': true,
    'overview:read': true,
    'reviews:read': true,
    'reviews:decide': true,
    'reviews:route:read': true,
    'appeals:read': true,
    'appeals:decide': true,
    'users:read': true,
    'users:unblock-levels': true,
    'users:adjust-coins': true,
    'users:grant-premium': true,
    'users:revoke-premium': true,
    'config:read': true,
    'config:write': true,
    'staff:manage': true,
    'audit:read': true,
  },
};

describe('role-matrix (every role x permission cell)', () => {
  const cells: Array<[AdminRole, AdminPermission, boolean]> = [];
  for (const role of ADMIN_ROLES) {
    for (const permission of ADMIN_PERMISSIONS) {
      cells.push([role, permission, EXPECTED_MATRIX[role][permission]]);
    }
  }

  it.each(cells)(
    'canAdminPerform(%s, %s) === %s',
    (role: AdminRole, permission: AdminPermission, expected: boolean) => {
      expect(canAdminPerform(role, permission)).toBe(expected);
    },
  );

  it('denies unknown roles', () => {
    expect(canAdminPerform('guest' as AdminRole, 'me:read')).toBe(false);
  });
});
