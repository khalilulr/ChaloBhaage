import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CreateAppealDto } from './appeals.dto';
import { AppealsService } from './appeals.service';

@ApiTags('appeals')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class AppealsController {
  constructor(private readonly appealsService: AppealsService) {}

  @Post('activities/:id/appeal')
  @ApiOperation({ summary: 'Submit an appeal for a flagged activity (users only, owner only)' })
  @ApiResponse({ status: 201, description: 'Appeal created' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED for guests' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND if activity missing or not owned' })
  @ApiResponse({ status: 409, description: 'NOT_APPEALABLE or APPEAL_EXISTS' })
  async createAppeal(
    @Param('id') activityId: string,
    @CurrentSubject() subject: CurrentSubject,
    @Body() dto: CreateAppealDto,
  ) {
    const appeal = await this.appealsService.create({
      activityId,
      actorId: subject.sub,
      actorType: subject.sub_type,
      reason: dto.reason ?? '',
    });
    return {
      appeal_id: appeal.id,
      activity_id: appeal.activityId,
      status: appeal.status,
      created_at: appeal.createdAt.toISOString(),
    };
  }

  @Get('appeals/:id')
  @ApiOperation({
    summary: 'Get appeal status timeline (owner only; no internal notes or reasons)',
  })
  @ApiResponse({ status: 200, description: 'Appeal status timeline' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  async getAppeal(@Param('id') appealId: string, @CurrentSubject() subject: CurrentSubject) {
    return this.appealsService.getForOwner(appealId, subject.sub);
  }
}
