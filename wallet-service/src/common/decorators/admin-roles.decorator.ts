import { SetMetadata } from '@nestjs/common';

export type WalletAdminRole = 'support' | 'super_admin';
export const ADMIN_ROLES_KEY = 'wallet_admin_roles';

export const AdminRoles = (...roles: WalletAdminRole[]) => SetMetadata(ADMIN_ROLES_KEY, roles);
