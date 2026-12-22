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
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { RevokeActivityDto } from './dto/progression.dto';
import { ProgressionService } from './progression.service';

@ApiTags('internal')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal')
export class InternalProgressionController {
  constructor(private readonly progressionService: ProgressionService) {}

  @Get('users/:id/progress')
  @ApiOperation({ summary: 'Internal lookup of user progression summary' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  async getUserProgress(@Param('id') userId: string) {
    return this.progressionService.getInternalProgress(userId);
  }

  @Post('streaks/revoke-activity')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Revoke a previously verified activity from streak history and recompute streak',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  async revokeActivity(@Body() dto: RevokeActivityDto) {
    return this.progressionService.revokeActivityStreakDay({
      activity_id: dto.activity_id,
      user_id: dto.user_id,
    });
  }
}
