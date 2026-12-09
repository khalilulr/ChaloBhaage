import { SetMetadata } from '@nestjs/common';

export type ConfigAdminRole = 'config_admin' | 'super_admin';
export const ADMIN_ROLES_KEY = 'config_admin_roles';

export const AdminRoles = (...roles: ConfigAdminRole[]) => SetMetadata(ADMIN_ROLES_KEY, roles);
