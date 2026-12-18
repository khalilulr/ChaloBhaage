import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RegisteredUserGuard } from '../../common/guards/registered-user.guard';
import { AreaRanksService } from './area-ranks.service';
import { ProfileQueryDto, UpdateAreaRanksDto } from './dto/progression.dto';
import { ProgressionService } from './progression.service';

@ApiTags('profile')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RegisteredUserGuard)
@Controller('profile')
export class ProfileController {
  constructor(
    private readonly progressionService: ProgressionService,
    private readonly areaRanksService: AreaRanksService,
  ) {}

  @Get('me')
  @ApiOperation({
    summary:
      'Get full mobile profile payload (ratings, tier progression, area ranks, records, personal bests, badges, level progress)',
  })
  @ApiResponse({
    status: 200,
    description: 'Full user profile contract',
    schema: {
      example: {
        data: {
          user: { id: 'u_01J...', displayName: 'Aarav', avatarUrl: null, isPro: false },
          ratings: {
            run: {
              elo: 1320,
              tier: { id: 'pupil', name: 'Pupil', order: 2 },
              nextTier: { id: 'specialist', name: 'Specialist', minElo: 1300 },
              eloToNextTier: 0,
              tierProgressPct: 100,
              requiresLevelsForNextTier: true,
              requiredLevelForNextTier: 4,
            },
            walk: {
              elo: 1200,
              tier: { id: 'newbie', name: 'Newbie', order: 1 },
              nextTier: { id: 'pupil', name: 'Pupil', minElo: 1100 },
              eloToNextTier: 0,
              tierProgressPct: 100,
              requiresLevelsForNextTier: true,
              requiredLevelForNextTier: 2,
            },
          },
          areaRanks: {
            enabled: true,
            items: [
              {
                scope: 'city',
                label: 'City',
                rank: 4,
                total: 214,
                delta: 2,
                caption: 'of 214 runners',
              },
            ],
          },
          records: {
            highestLevelCleared: 2,
            currentLevel: 3,
            levelsClearedCount: 2,
            longestStreakDays: 7,
            currentStreakDays: 3,
            raceWins: 1,
            totalDistanceKm: 42.5,
          },
          personalBests: [
            { id: 'best_10k', label: 'Best 10K', value: '48:12', unit: 'time', runId: 'a_01J...' },
          ],
          badges: {
            earnedCount: 2,
            totalCount: 7,
            featuredLimit: 3,
            featured: [],
            recent: [],
            locked: [],
          },
          levelProgress: {
            levelId: 'level_3',
            order: 3,
            title: 'Level 3',
            objective: '3.0 km under 27:00',
            rewardCoins: 50,
            progressPct: 67,
            progressLabel: '2.0 / 3.0 km',
          },
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  async getMyProfile(@CurrentSubject() subject: RequestSubject, @Query() query: ProfileQueryDto) {
    return this.progressionService.getFullProfile(subject.sub, query.mode ?? 'run');
  }

  @Patch('area-ranks')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Enable or disable area-ranks consent and update approximate area (city, state, country ISO)',
    description:
      'Stores approximate city/state/country only (no GPS coordinates). Disabling removes stored area and excludes the user from area leaderboards immediately.',
  })
  @ApiResponse({
    status: 200,
    description: 'Updated consent, areaRanks, and full profile',
    schema: {
      example: {
        data: {
          enabled: true,
          area: { city: 'Bengaluru', state: 'Karnataka', country: 'IN' },
          areaRanks: { enabled: true, items: [] },
          profile: {},
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED' })
  async updateAreaRanks(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: UpdateAreaRanksDto,
  ) {
    const updated = await this.areaRanksService.updateAreaRanks(subject.sub, {
      enabled: dto.enabled,
      area: dto.area,
    });
    const profile = await this.progressionService.getFullProfile(subject.sub, 'run');
    return {
      enabled: updated.enabled,
      area: updated.area,
      areaRanks: profile.areaRanks,
      profile,
    };
  }
}
