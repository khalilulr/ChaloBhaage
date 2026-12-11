import { Injectable, Logger } from '@nestjs/common';
import { AdminAudit } from '@prisma/client';
import { Request } from 'express';
import { AppException } from '../../common/errors/app.exception';
import { generateId } from '../../common/ids/generate-id';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { sanitizeRequestSummary } from '../../domain/audit/audit-sanitizer';
import { AdminAuditRepository } from '../../repositories/admin-audit.repository';

export interface AuditedRequest extends Request {
  admin?: AuthenticatedAdmin;
  __audited?: boolean;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly auditRepo: AdminAuditRepository) {}

  async record(params: {
    adminId: string | null;
    role: string | null;
    method: string;
    route: string;
    target: string | null;
    requestSummary: Record<string, unknown>;
    status: number;
  }): Promise<void> {
    try {
      await this.auditRepo.create({
        id: generateId.audit(),
        adminId: params.adminId,
        role: params.role,
        method: params.method.toUpperCase(),
        route: params.route,
        target: params.target,
        requestSummary: sanitizeRequestSummary(params.requestSummary),
        status: params.status,
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed writing admin_audit row: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async recordFromHttp(req: AuditedRequest, status: number, targetParam = 'id'): Promise<void> {
    if (req.__audited) {
      return;
    }
    req.__audited = true;

    const route = resolveRoutePattern(req);
    const params = (req.params ?? {}) as Record<string, string | undefined>;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const target =
      params[targetParam] ??
      params['id'] ??
      params['assessment_id'] ??
      params['section'] ??
      (typeof body['email'] === 'string' ? body['email'].trim().toLowerCase() : null) ??
      null;

    const summary = sanitizeRequestSummary({
      ...(Object.keys(req.query ?? {}).length > 0 ? { query: req.query } : {}),
      ...(req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0
        ? { body: req.body }
        : {}),
    });

    await this.record({
      adminId: req.admin?.id ?? null,
      role: req.admin?.role ?? null,
      method: req.method,
      route,
      target,
      requestSummary: summary,
      status,
    });
  }

  async list(filter: {
    adminId?: string;
    route?: string;
    target?: string;
    method?: string;
    from?: string;
    to?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: AdminAudit[]; total: number }> {
    const fromDate = filter.from ? new Date(filter.from) : undefined;
    const toDate = filter.to ? new Date(filter.to) : undefined;
    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
      throw AppException.validationFailed('Query parameter "from" must be <= "to"');
    }

    return this.auditRepo.findMany({
      adminId: filter.adminId,
      route: filter.route,
      target: filter.target,
      method: filter.method,
      from: fromDate,
      to: toDate,
      limit: filter.limit,
      offset: filter.offset,
    });
  }
}

function resolveRoutePattern(req: Request): string {
  const routeObj = req.route as { path?: string } | undefined;
  if (routeObj?.path) {
    const base = req.baseUrl ?? '';
    return `${base}${routeObj.path}` || req.path;
  }
  return req.path;
}
