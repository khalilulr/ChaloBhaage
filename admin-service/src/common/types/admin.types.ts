export const ADMIN_ROLES = ['reviewer', 'support', 'config_admin', 'super_admin'] as const;

export type AdminRole = (typeof ADMIN_ROLES)[number];

export interface AuthenticatedAdmin {
  id: string;
  email: string;
  role: AdminRole;
}
