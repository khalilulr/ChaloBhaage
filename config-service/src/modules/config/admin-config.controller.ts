import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CurrentAdmin } from '../../common/decorators/admin-actor.decorator';
import { AdminRoles } from '../../common/decorators/admin-roles.decorator';
import { AppException } from '../../common/errors/app.exception';
import { AdminActor, AdminGuard } from '../../common/guards/admin.guard';
import { ConfigLifecycleService } from './config-lifecycle.service';
import { AuditQueryDto, PublishConfigDto, RollbackConfigDto } from './dto/config.dto';

@ApiTags('admin-config')
@ApiSecurity('internal-token')
@ApiHeader({ name: 'X-Admin-Id', required: true })
@ApiHeader({ name: 'X-Admin-Role', required: true, enum: ['config_admin', 'super_admin'] })
@UseGuards(AdminGuard)
@AdminRoles('config_admin', 'super_admin')
@Controller('admin')
export class AdminConfigController {
  constructor(private readonly configService: ConfigLifecycleService) {}

  @Get('config/draft')
  @ApiOperation({ summary: 'Get pending draft sections and merged snapshot preview' })
  async getDraft() {
    return this.configService.getDraftState();
  }

  @Put('config/:section')
  @ApiOperation({ summary: 'Replace a draft section after per-section validation' })
  @ApiResponse({ status: 200, description: 'Draft section saved' })
  @ApiResponse({ status: 422, description: 'Invalid section or section validation failed' })
  async putDraftSection(
    @Param('section') section: string,
    @Body() body: unknown,
    @CurrentAdmin() admin: AdminActor,
  ) {
    const saved = await this.configService.upsertDraftSection(section, body, {
      id: admin.admin_id,
      role: admin.role,
    });
    return {
      section: saved.section,
      body: saved.body,
      updated_by: saved.updated_by,
      updated_at: saved.updated_at.toISOString(),
    };
  }

  @Post('config/validate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validate merged draft snapshot against all config rules' })
  async validateDrafts() {
    return this.configService.validatePendingSnapshot();
  }

  @Post('config/publish')
  @ApiOperation({ summary: 'Publish merged drafts as a new config version' })
  @ApiResponse({ status: 201, description: 'Published new config version' })
  @ApiResponse({ status: 422, description: 'Summary invalid or snapshot validation failed' })
  async publish(
    @Body() dto: PublishConfigDto,
    @CurrentAdmin() admin: AdminActor,
    @Headers('x-trace-id') traceId?: string,
  ) {
    const created = await this.configService.publish(
      { summary: dto.summary, effective_at: dto.effective_at },
      { id: admin.admin_id, role: admin.role },
      traceId,
    );
    return {
      version: created.version,
      published_by: created.published_by,
      summary: created.summary,
      effective_at: created.effective_at.toISOString(),
      announced_at: created.announced_at ? created.announced_at.toISOString() : null,
      created_at: created.created_at.toISOString(),
      snapshot: created.snapshot,
    };
  }

  @Get('config/versions')
  @ApiOperation({ summary: 'List all published and scheduled config versions' })
  async listVersions() {
    const versions = await this.configService.listVersions();
    return {
      items: versions.map((v) => ({
        version: v.version,
        published_by: v.published_by,
        summary: v.summary,
        effective_at: v.effective_at.toISOString(),
        announced_at: v.announced_at ? v.announced_at.toISOString() : null,
        created_at: v.created_at.toISOString(),
      })),
    };
  }

  @Get('config/versions/:n')
  @ApiOperation({ summary: 'Get a specific config version including its full snapshot' })
  @ApiResponse({ status: 404, description: 'Version not found' })
  async getVersion(@Param('n') nParam: string) {
    const parsed = Number(nParam);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw AppException.validationFailed('Invalid version parameter.', [
        { field: 'n', rule: 'positive_integer', message: 'Version must be an integer >= 1.' },
      ]);
    }
    const found = await this.configService.getVersion(parsed);
    if (!found) {
      throw AppException.notFound(`Config version ${parsed}`);
    }
    return {
      version: found.version,
      published_by: found.published_by,
      summary: found.summary,
      effective_at: found.effective_at.toISOString(),
      announced_at: found.announced_at ? found.announced_at.toISOString() : null,
      created_at: found.created_at.toISOString(),
      snapshot: found.snapshot,
    };
  }

  @Post('config/rollback')
  @ApiOperation({ summary: 'Rollback by publishing an older version snapshot as a new version' })
  @ApiResponse({ status: 201, description: 'New version published from rollback target' })
  @ApiResponse({ status: 404, description: 'Target version not found' })
  async rollback(
    @Body() dto: RollbackConfigDto,
    @CurrentAdmin() admin: AdminActor,
    @Headers('x-trace-id') traceId?: string,
  ) {
    const created = await this.configService.rollback(
      { version: dto.version, summary: dto.summary },
      { id: admin.admin_id, role: admin.role },
      traceId,
    );
    return {
      version: created.version,
      published_by: created.published_by,
      summary: created.summary,
      effective_at: created.effective_at.toISOString(),
      announced_at: created.announced_at ? created.announced_at.toISOString() : null,
      created_at: created.created_at.toISOString(),
      snapshot: created.snapshot,
    };
  }

  @Get('audit')
  @ApiOperation({ summary: 'List paginated admin and system config audit entries' })
  async listAudit(@Query() query: AuditQueryDto) {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const page = await this.configService.listAuditLogsPaginated(limit, offset);
    return {
      items: page.items.map((row) => ({
        id: row.id,
        actor_id: row.actor_id,
        actor_role: row.actor_role,
        action: row.action,
        target: row.target,
        before: row.before,
        after: row.after,
        at: row.at.toISOString(),
      })),
      total: page.total,
      limit: page.limit,
      offset: page.offset,
    };
  }
}
