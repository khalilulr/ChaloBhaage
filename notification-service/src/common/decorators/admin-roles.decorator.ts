import { SetMetadata } from '@nestjs/common';

export type NotificationAdminRole = 'support' | 'super_admin';
export const ADMIN_ROLES_KEY = 'notification_admin_roles';

export const AdminRoles = (...roles: NotificationAdminRole[]) =>
  SetMetadata(ADMIN_ROLES_KEY, roles);
