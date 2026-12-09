import { SetMetadata } from '@nestjs/common';

export type SubscriptionAdminRole = 'support' | 'super_admin';
export const ADMIN_ROLES_KEY = 'subscription_admin_roles';

export const AdminRoles = (...roles: SubscriptionAdminRole[]) =>
  SetMetadata(ADMIN_ROLES_KEY, roles);
