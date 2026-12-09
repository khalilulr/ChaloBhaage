import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CountersService } from './counters.service';

@ApiTags('me')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('me')
export class MeLevelAccessController {
  constructor(private readonly countersService: CountersService) {}

  @Get('level-access')
  @ApiOperation({ summary: 'Check whether the authenticated subject can access ranked levels' })
  @ApiResponse({ status: 200 })
  async getMyLevelAccess(@CurrentSubject() subject: CurrentSubject) {
    if (subject.sub_type !== 'user') {
      return {
        levels_available: false,
        reason: 'account_required',
        blocked_until: null,
      };
    }

    const access = await this.countersService.getLevelAccess(subject.sub);
    return {
      levels_available: access.levels_available,
      reason: access.reason,
      blocked_until: access.blocked_until,
    };
  }
}
