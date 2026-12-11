import { Injectable } from '@nestjs/common';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { DownstreamClient } from '../../downstream/downstream.client';
import {
  ConfigListQueryDto,
  PublishConfigDto,
  RollbackConfigDto,
  ValidateConfigDto,
  validateConfigSectionPayload,
} from './dto/config-proxy.dto';

@Injectable()
export class ConfigProxyService {
  constructor(private readonly downstream: DownstreamClient) {}

  async getDraft(admin: AuthenticatedAdmin, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'GET',
      path: '/internal/config/draft',
      admin,
      traceId,
    });
  }

  async updateSection(admin: AuthenticatedAdmin, section: string, body: unknown, traceId?: string) {
    const sanitized = validateConfigSectionPayload(section, body);
    return this.downstream.request({
      service: 'config',
      method: 'PUT',
      path: `/internal/config/${encodeURIComponent(section)}`,
      admin,
      body: sanitized,
      traceId,
    });
  }

  async validate(admin: AuthenticatedAdmin, dto: ValidateConfigDto, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'POST',
      path: '/internal/config/validate',
      admin,
      body: {
        ...(dto.section !== undefined ? { section: dto.section } : {}),
        ...(dto.data !== undefined ? { data: dto.data } : {}),
      },
      traceId,
    });
  }

  async publish(admin: AuthenticatedAdmin, dto: PublishConfigDto, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'POST',
      path: '/internal/config/publish',
      admin,
      body: {
        summary: dto.summary,
        ...(dto.effective_at !== undefined ? { effective_at: dto.effective_at } : {}),
      },
      traceId,
    });
  }

  async getVersions(admin: AuthenticatedAdmin, query: ConfigListQueryDto, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'GET',
      path: '/internal/config/versions',
      admin,
      query: { limit: query.limit, cursor: query.cursor },
      traceId,
    });
  }

  async rollback(admin: AuthenticatedAdmin, dto: RollbackConfigDto, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'POST',
      path: '/internal/config/rollback',
      admin,
      body: { version: dto.version, summary: dto.summary },
      traceId,
    });
  }

  async getAudit(admin: AuthenticatedAdmin, query: ConfigListQueryDto, traceId?: string) {
    return this.downstream.request({
      service: 'config',
      method: 'GET',
      path: '/internal/config/audit',
      admin,
      query: { limit: query.limit, cursor: query.cursor },
      traceId,
    });
  }
}
