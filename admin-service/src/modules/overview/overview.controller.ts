import { Controller, Get, Headers, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { OverviewService } from './overview.service';

@ApiTags('Overview')
@ApiBearerAuth()
@Controller('overview')
@UseGuards(AdminJwtAuthGuard, RolesGuard)
export class OverviewController {
  constructor(private readonly overviewService: OverviewService) {}

  @Get()
  @RequirePermission('overview:read')
  @ApiOperation({ summary: 'Best-effort admin overview across verification, wallet, and config' })
  async getOverview(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.overviewService.getOverview(admin, traceId);
  }
}
