import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { UserOnlyGuard } from '../../common/guards/user-only.guard';
import {
  CreateShareCardDto,
  ListShareCardsQueryDto,
  ShareCardEligibilityQueryDto,
} from './dto/share.dto';
import { SharesService } from './shares.service';

@ApiTags('share-cards')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('share-cards')
export class ShareCardsController {
  constructor(private readonly sharesService: SharesService) {}

  @Get('config')
  @ApiOperation({
    summary:
      'Server-driven share card config, active themes (with Wallet prices), toggle defaults, and dimensions',
  })
  @ApiResponse({
    status: 200,
    description: 'Active share card themes, toggle defaults, dimensions, and public base URL.',
    schema: {
      example: {
        data: {
          themes: [
            {
              id: 'chalk',
              name: 'Chalk',
              shop_item_id: null,
              price: null,
              colors: {
                background: '#F1EDE4',
                surface: '#E6E0D3',
                border: '#CFC7B6',
                text: '#17191B',
                muted_text: '#5A5E63',
                accent: '#FF5B1F',
                route_stroke: '#000000',
              },
            },
            {
              id: 'dusk',
              name: 'Dusk',
              shop_item_id: 'theme_dusk',
              price: 150,
              colors: {
                background: '#1F1435',
                surface: '#2D1B4E',
                border: '#4C3575',
                text: '#FFF7ED',
                muted_text: '#D6C7F0',
                accent: '#F97316',
                route_stroke: '#FB923C',
              },
            },
          ],
          toggles: {
            route: { default: true },
            pace: { default: true },
            coins: { default: true },
            podium: { default: false },
          },
          card: { width: 1080, height: 1350 },
          public_base_url: 'http://localhost:3000',
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 503, description: 'SERVICE_UNAVAILABLE' })
  getConfig() {
    return this.sharesService.getShareCardsConfig();
  }

  @Get('eligibility')
  @UseGuards(UserOnlyGuard)
  @ApiOperation({
    summary:
      'Check share card eligibility and privacy-safe server preview for a run or finished race',
  })
  @ApiResponse({
    status: 200,
    description:
      'Eligibility status, denial reason (if any), preview data, available toggles, and existing card ID.',
    schema: {
      example: {
        data: {
          eligible: true,
          reason: null,
          type: 'run',
          preview: {
            title: 'Morning Run',
            date: '2026-12-10',
            distance_label: '5.12 KM',
            pace_label: '4:53 /KM',
            coins_label: '+40',
            podium_label: null,
            route_preview: {
              points: [
                [0.12, 0.84],
                [0.51, 0.42],
                [0.89, 0.16],
              ],
            },
          },
          available_toggles: { route: true, pace: true, coins: true, podium: false },
          existing_card_id: null,
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 503, description: 'SERVICE_UNAVAILABLE' })
  getEligibility(
    @CurrentSubject() subject: RequestSubject,
    @Query() query: ShareCardEligibilityQueryDto,
  ) {
    return this.sharesService.getEligibility(subject, query);
  }

  @Get()
  @UseGuards(UserOnlyGuard)
  @ApiOperation({
    summary: 'List caller share cards with keyset pagination (hides revoked by default)',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of share cards owned by the caller.' })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED' })
  listCards(@CurrentSubject() subject: RequestSubject, @Query() query: ListShareCardsQueryDto) {
    return this.sharesService.listShareCards(subject, query);
  }

  @Post()
  @UseGuards(UserOnlyGuard)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary:
      'Create a privacy-safe share card (idempotent with Idempotency-Key, deduplicates same activity + options)',
  })
  @ApiResponse({ status: 201, description: 'Share card created and rendered.' })
  @ApiResponse({
    status: 200,
    description: 'Idempotent replay or existing active card returned (existing=true).',
  })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({
    status: 403,
    description:
      'ACCOUNT_REQUIRED | NOT_OWNER | THEME_NOT_OWNED (details: { shop_item_id, price })',
  })
  @ApiResponse({ status: 404, description: 'ACTIVITY_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'IDEMPOTENCY_CONFLICT' })
  @ApiResponse({
    status: 422,
    description:
      'ACTIVITY_NOT_VERIFIED | OPTION_NOT_AVAILABLE | IDEMPOTENCY_KEY_REQUIRED | VALIDATION_FAILED',
  })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED' })
  @ApiResponse({ status: 503, description: 'SERVICE_UNAVAILABLE | STORAGE_UNAVAILABLE' })
  async createCard(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: CreateShareCardDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.sharesService.createShareCard(subject, dto, idempotencyKey);
    res.status(result.statusCode);
    return result.payload;
  }

  @Delete(':id')
  @UseGuards(UserOnlyGuard)
  @ApiOperation({
    summary:
      'Revoke an own share card immediately (idempotent on already-revoked or missing own card)',
  })
  @ApiParam({ name: 'id', example: 'sh_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @ApiResponse({ status: 200, description: 'Card revoked (or already revoked/missing).' })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND (belongs to another user)' })
  revokeCard(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.sharesService.revokeShareCard(id, subject);
  }
}
