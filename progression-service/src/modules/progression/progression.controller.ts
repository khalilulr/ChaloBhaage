import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RegisteredUserGuard } from '../../common/guards/registered-user.guard';
import {
  LeaderboardQueryDto,
  PutFeaturedBadgesDto,
  StreakFreezeDto,
  UpdateStreakTimezoneDto,
} from './dto/progression.dto';
import { ProgressionService } from './progression.service';

@ApiTags('progression')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class ProgressionController {
  constructor(private readonly progressionService: ProgressionService) {}

  @Get('me/profile')
  @UseGuards(RegisteredUserGuard)
  @ApiOperation({ summary: 'Get authenticated user progression profile' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  async getMyProfile(@CurrentSubject() subject: RequestSubject) {
    return this.progressionService.getProfile(subject.sub);
  }

  @Get('me/badges')
  @UseGuards(RegisteredUserGuard)
  @ApiOperation({ summary: 'Get earned and available badges for authenticated user' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  async getMyBadges(@CurrentSubject() subject: RequestSubject) {
    return this.progressionService.getBadges(subject.sub);
  }

  @Put('me/badges/featured')
  @UseGuards(RegisteredUserGuard)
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
  @UseGuards(RegisteredUserGuard)
  @ApiOperation({
    summary:
      'Get paginated leaderboard by mode (run|walk) and scope (global|distance_10k|city|state|country)',
    description:
      'Returns extended leaderboard response (scope, scopeKey, label, me, items, nextCursor) while preserving backward-compatible entries/caller fields.',
  })
  @ApiResponse({
    status: 200,
    description: 'Leaderboard page',
    schema: {
      example: {
        data: {
          scope: 'city',
          scopeKey: 'IN:karnataka:bengaluru',
          label: 'City',
          me: { rank: 2, total: 25, elo: 1320, delta: 1 },
          items: [
            {
              rank: 1,
              userId: 'u_01J...',
              displayName: 'Riya',
              avatarUrl: null,
              elo: 1410,
              tier: 'specialist',
              isMe: false,
            },
          ],
          nextCursor: null,
          type: 'run',
          limit: 20,
          entries: [{ rank: 1, user_id: 'u_01J...', rating: 1410, tier: 'specialist' }],
          caller: { user_id: 'u_01J...', rating: 1320, tier: 'specialist', rank: 2 },
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED' })
  async getLeaderboard(
    @CurrentSubject() subject: RequestSubject,
    @Query() query: LeaderboardQueryDto,
  ) {
    return this.progressionService.getLeaderboard(subject.sub, {
      mode: query.mode ?? query.type ?? 'run',
      type: query.type ?? query.mode ?? 'run',
      scope: query.scope ?? 'global',
      cursor: query.cursor,
      limit: query.limit ?? 20,
    });
  }

  @Get('streak')
  @ApiOperation({
    summary:
      'Server-driven Streak screen data (28-day calendar ending today, week summary, freezes inventory & freezable dates)',
  })
  @ApiResponse({
    status: 200,
    description: 'Streak summary, 28-day calendar (oldest first), and freeze inventory.',
    schema: {
      example: {
        data: {
          current_streak_days: 12,
          longest_streak_days: 21,
          week: { active_days: 6, total_days: 7, start_date: '2026-12-21' },
          timezone: 'Asia/Kolkata',
          today: '2026-12-22',
          calendar_leading_offset_days: 2,
          calendar: [{ date: '2026-11-25', status: 'missed', can_freeze: false }],
          freezes: {
            available: 2,
            protect_window_days: 7,
            freezable_dates: ['2026-12-21'],
            shop_item_id: 'streak_freeze',
            price: 100,
          },
          legend: [
            { status: 'active', label: 'Active' },
            { status: 'missed', label: 'Missed' },
            { status: 'freeze', label: 'Freeze used' },
            { status: 'rest', label: 'Rest day' },
            { status: 'today_pending', label: 'Today' },
            { status: 'future', label: 'Upcoming' },
          ],
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  async getStreak(
    @CurrentSubject() subject: RequestSubject,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.progressionService.getStreakView(
      { sub: subject.sub, sub_type: subject.sub_type },
      new Date(),
      traceId ?? '',
    );
  }

  @Patch('streak/timezone')
  @UseGuards(RegisteredUserGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update the user IANA timezone used for streak day boundaries' })
  @ApiResponse({ status: 200, description: 'Updated streak view in new timezone.' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED' })
  async updateStreakTimezone(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: UpdateStreakTimezoneDto,
  ) {
    return this.progressionService.updateTimezone(subject.sub, dto.timezone);
  }

  @Post('streak/freeze')
  @UseGuards(RegisteredUserGuard)
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary:
      'Use a streak freeze for a missed freezable date in user timezone (idempotent with Idempotency-Key)',
  })
  @ApiResponse({
    status: 200,
    description:
      'Freeze applied (or idempotent replay returned without consuming a second freeze).',
    schema: {
      example: {
        data: {
          date: '2026-12-21',
          freezes_remaining: 1,
          freezes_available: 1,
          current_streak_days: 12,
          longest_streak_days: 21,
          current_days: 12,
          longest_days: 21,
          calendar_day: { date: '2026-12-21', status: 'freeze', can_freeze: false },
          replayed: false,
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 409, description: 'IDEMPOTENCY_CONFLICT' })
  @ApiResponse({
    status: 422,
    description:
      'NO_FREEZES_AVAILABLE | DATE_NOT_FREEZABLE (details.reason: outside_window | already_protected | not_missed | too_old) | IDEMPOTENCY_KEY_REQUIRED | VALIDATION_FAILED',
  })
  @ApiResponse({ status: 503, description: 'SERVICE_UNAVAILABLE' })
  async applyStreakFreeze(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: StreakFreezeDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.progressionService.applyStreakFreeze(
      subject.sub,
      dto.date,
      new Date(),
      traceId ?? '',
      idempotencyKey ?? '',
    );
  }
}
