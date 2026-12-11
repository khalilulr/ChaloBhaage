import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuditService } from './audit.service';
import { ListAuditQueryDto } from './dto/list-audit.dto';

@ApiTags('Audit')
@ApiBearerAuth()
@Controller('audit')
@UseGuards(AdminJwtAuthGuard, RolesGuard)
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get()
  @RequirePermission('audit:read')
  @ApiOperation({ summary: 'List admin audit log entries (super_admin only)' })
  async listAudit(@Query() query: ListAuditQueryDto) {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const result = await this.auditService.list({
      adminId: query.admin_id,
      route: query.route,
      target: query.target,
      method: query.method,
      from: query.from,
      to: query.to,
      limit,
      offset,
    });
    return {
      items: result.items,
      total: result.total,
      limit,
      offset,
    };
  }
}
