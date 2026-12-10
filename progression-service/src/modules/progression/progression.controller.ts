import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RegisteredUserGuard } from '../../common/guards/registered-user.guard';
import { LeaderboardQueryDto, PutFeaturedBadgesDto, StreakFreezeDto } from './dto/progression.dto';
import { ProgressionService } from './progression.service';

@ApiTags('progression')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RegisteredUserGuard)
@Controller()
export class ProgressionController {
  constructor(private readonly progressionService: ProgressionService) {}

  @Get('me/profile')
  @ApiOperation({ summary: 'Get authenticated user progression profile' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  async getMyProfile(@CurrentSubject() subject: RequestSubject) {
    return this.progressionService.getProfile(subject.sub);
  }

  @Get('me/badges')
  @ApiOperation({ summary: 'Get earned and available badges for authenticated user' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  async getMyBadges(@CurrentSubject() subject: RequestSubject) {
    return this.progressionService.getBadges(subject.sub);
  }

  @Put('me/badges/featured')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Set up to 3 earned featured badges' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 422, description: 'BADGE_NOT_EARNED | VALIDATION_FAILED' })
  async setFeaturedBadges(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: PutFeaturedBadgesDto,
  ) {
    return this.progressionService.setFeaturedBadges(subject.sub, dto.badge_ids);
  }

  @Get('leaderboard')
  @ApiOperation({ summary: 'Get top N users by rating and caller rank (IDs and tiers only)' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  async getLeaderboard(
    @CurrentSubject() subject: RequestSubject,
    @Query() query: LeaderboardQueryDto,
  ) {
    return this.progressionService.getLeaderboard(
      subject.sub,
      query.type ?? 'run',
      query.limit ?? 20,
    );
  }

  @Post('streak/freeze')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Apply a streak freeze to a missed UTC day within the last 7 days' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 422, description: 'NO_FREEZES_AVAILABLE | VALIDATION_FAILED' })
  async applyStreakFreeze(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: StreakFreezeDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.progressionService.applyStreakFreeze(
      subject.sub,
      dto.date,
      new Date(),
      traceId ?? '',
    );
  }
}
