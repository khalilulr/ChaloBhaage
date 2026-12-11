import { SetMetadata } from '@nestjs/common';

export type AdminRole = 'reviewer' | 'support' | 'super_admin';

export const ADMIN_ROLES_KEY = 'admin_roles';

export const AdminRoles = (...roles: AdminRole[]) => SetMetadata(ADMIN_ROLES_KEY, roles);
