import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AdminRoles } from '../../common/decorators/admin-roles.decorator';
import { CurrentAdmin } from '../../common/decorators/current-subject.decorator';
import { AdminContext, AdminGuard } from '../../common/guards/admin.guard';
import { DecideAppealDto, ListAppealsQueryDto } from './appeals.dto';
import { AppealsService } from './appeals.service';

@ApiTags('admin-appeals')
@ApiSecurity('internal-token')
@ApiHeader({ name: 'X-Admin-Id', required: true })
@ApiHeader({ name: 'X-Admin-Role', required: true, enum: ['reviewer', 'support', 'super_admin'] })
@UseGuards(AdminGuard)
@Controller('admin/appeals')
export class AdminAppealsController {
  constructor(private readonly appealsService: AppealsService) {}

  @Get()
  @AdminRoles('reviewer', 'support')
  @ApiOperation({ summary: 'List appeals queue (oldest first)' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ADMIN_ROLE_REQUIRED' })
  async listAppeals(@Query() query: ListAppealsQueryDto) {
    return this.appealsService.listAppeals(query);
  }

  @Post(':id/decision')
  @AdminRoles('reviewer')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Decide an open appeal (overturned or upheld; note required)' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ADMIN_ROLE_REQUIRED' })
  @ApiResponse({ status: 409, description: 'ALREADY_DECIDED' })
  @ApiResponse({ status: 422, description: 'NOTE_REQUIRED or VALIDATION_FAILED' })
  async decideAppeal(
    @Param('id') appealId: string,
    @CurrentAdmin() admin: AdminContext,
    @Body() dto: DecideAppealDto,
  ) {
    const res = await this.appealsService.decide({
      appealId,
      actorId: admin.id,
      outcome: dto.outcome,
      note: dto.note ?? '',
    });
    return {
      appeal_id: res.appeal.id,
      activity_id: res.appeal.activityId,
      status: res.appeal.status,
      final_outcome: res.assessment.finalOutcome,
      decided_by: res.appeal.decidedBy,
      decided_at: res.appeal.decidedAt ? res.appeal.decidedAt.toISOString() : null,
    };
  }
}
