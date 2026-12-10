import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiHeader,
  ApiOperation,
  ApiProperty,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { AdminRoles } from '../../common/decorators/admin-roles.decorator';
import { CurrentAdmin } from '../../common/decorators/current-subject.decorator';
import { AdminContext, AdminGuard } from '../../common/guards/admin.guard';
import { validateRequiredNote } from '../../common/validation/note.validator';
import { CountersService } from './counters.service';

export class UnblockLevelsDto {
  @ApiProperty({ minLength: 5, maxLength: 500, example: 'Support cleared user account.' })
  @IsOptional()
  @IsString()
  note?: string;
}

@ApiTags('admin-users')
@ApiSecurity('internal-token')
@ApiHeader({ name: 'X-Admin-Id', required: true })
@ApiHeader({ name: 'X-Admin-Role', required: true, enum: ['reviewer', 'support', 'super_admin'] })
@UseGuards(AdminGuard)
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly countersService: CountersService) {}

  @Get(':id/risk-profile')
  @AdminRoles('reviewer', 'support')
  @ApiOperation({
    summary: 'Get user risk profile, baselines, assessments, appeals, and block history',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ADMIN_ROLE_REQUIRED' })
  async getRiskProfile(@Param('id') userId: string) {
    return this.countersService.getRiskProfile(userId);
  }

  @Post(':id/unblock-levels')
  @AdminRoles('support')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Manually lift user level block and reset confirmed counter (support or super_admin)',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ADMIN_ROLE_REQUIRED' })
  @ApiResponse({ status: 422, description: 'NOTE_REQUIRED or VALIDATION_FAILED' })
  async unblockLevels(
    @Param('id') userId: string,
    @CurrentAdmin() admin: AdminContext,
    @Body() dto: UnblockLevelsDto,
  ) {
    const note = validateRequiredNote(dto.note);
    const updated = await this.countersService.manualUnblock({
      userId,
      actorId: admin.id,
      note,
    });
    return {
      user_id: userId,
      blocked: false,
      blocked_until: updated.blockedUntil ? updated.blockedUntil.toISOString() : null,
      confirmed_count: updated.confirmedCount,
    };
  }
}
