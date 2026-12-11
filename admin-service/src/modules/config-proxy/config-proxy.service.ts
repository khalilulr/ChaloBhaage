import { Injectable } from '@nestjs/common';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { DownstreamClient } from '../../downstream/downstream.client';
import {
  ConfigAuditQueryDto,
  PublishConfigDto,
  RollbackConfigDto,
  validateConfigSectionPayload,
} from './dto/config-proxy.dto';

@Injectable()
export class ConfigProxyService {
  constructor(private readonly downstream: DownstreamClient) {}

  async getDraft(admin: AuthenticatedAdmin, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'GET',
      path: '/admin/config/draft',
      admin,
      traceId,
    });
  }

  async updateSection(admin: AuthenticatedAdmin, section: string, body: unknown, traceId?: string) {
    const sanitized = validateConfigSectionPayload(section, body);
    return this.downstream.request({
      service: 'config',
      method: 'PUT',
      path: `/admin/config/${encodeURIComponent(section)}`,
      admin,
      body: sanitized,
      traceId,
    });
  }

  async validate(admin: AuthenticatedAdmin, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'POST',
      path: '/admin/config/validate',
      admin,
      traceId,
    });
  }

  async publish(admin: AuthenticatedAdmin, dto: PublishConfigDto, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'POST',
      path: '/admin/config/publish',
      admin,
      body: {
        summary: dto.summary,
        ...(dto.effective_at !== undefined ? { effective_at: dto.effective_at } : {}),
      },
      traceId,
    });
  }

  async getVersions(admin: AuthenticatedAdmin, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'GET',
      path: '/admin/config/versions',
      admin,
      traceId,
    });
  }

  async rollback(admin: AuthenticatedAdmin, dto: RollbackConfigDto, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'POST',
      path: '/admin/config/rollback',
      admin,
      body: { version: dto.version, summary: dto.summary },
      traceId,
    });
  }

  async getAudit(admin: AuthenticatedAdmin, query: ConfigAuditQueryDto, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'GET',
      path: '/admin/audit',
      admin,
      query: { limit: query.limit, offset: query.offset },
      traceId,
    });
  }
}
