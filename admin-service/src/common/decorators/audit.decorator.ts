import { SetMetadata } from '@nestjs/common';

export const AUDIT_ACTION_KEY = 'audit_action';

export interface AuditMetadata {
  alwaysAudit?: boolean;
  targetParam?: string;
}

/**
 * Marks a route (e.g., GET user profile or wallet read) to always be audited
 * even though it uses GET. All write HTTP methods (POST/PUT/PATCH/DELETE) are audited automatically.
 */
export const AuditRead = (targetParam = 'id') =>
  SetMetadata(AUDIT_ACTION_KEY, { alwaysAudit: true, targetParam } satisfies AuditMetadata);
