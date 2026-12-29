import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiExtraModels,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Response } from 'express';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ActivityQueryService } from './activity-query.service';
import { ActivityUploadService } from './activity-upload.service';
import {
  ActivityConfigResponseDto,
  ActivityDetailDto,
  ActivityListResponseDto,
  ActivityNeedsReviewDto,
  ActivitySummaryDto,
  UpdateActivityDto,
} from './dto/activity-read.dto';
import { SubmitActivityDto, SubmitActivityResponseDto } from './dto/submit-activity.dto';
import { UploadBodyInterceptor, UploadRequest } from './upload-body.interceptor';

@ApiTags('activities')
@ApiBearerAuth()
@ApiExtraModels(ActivityDetailDto, ActivityNeedsReviewDto)
@Controller('activities')
export class ActivitiesController {
  constructor(
    private readonly uploadService: ActivityUploadService,
    private readonly queryService: ActivityQueryService,
  ) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(UploadBodyInterceptor)
  @ApiOperation({
    summary: 'Submit a finished run, walk, or treadmill activity',
    description:
      'Accepts uncompressed or gzip-compressed JSON payloads up to configured size limits. Authenticated guests and users are allowed; owner_id and owner_type are always derived from JWT.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Client-generated idempotency key; must equal client_run_id.',
    schema: { type: 'string', minLength: 8, maxLength: 64, example: 'run-2026-12-01-001' },
  })
  @ApiHeader({
    name: 'Content-Encoding',
    required: false,
    description: 'Set to gzip when sending gzip-compressed JSON body.',
    schema: { type: 'string', enum: ['gzip', 'identity'] },
  })
  @ApiHeader({
    name: 'x-trace-id',
    required: false,
    description: 'Optional request trace ID propagated to logs and outbox events.',
    schema: { type: 'string' },
  })
  @ApiBody({
    type: SubmitActivityDto,
    examples: {
      run: {
        summary: 'Outdoor Run (GPS track)',
        value: {
          client_run_id: 'run-2026-12-01-001',
          activity_type: 'run',
          started_at: '2026-12-02T05:00:00.000Z',
          ended_at: '2026-12-02T05:25:00.000Z',
          duration_s: 1500,
          reported_distance_m: 5000,
          room_id: 'room_weekly_5k',
          device_model: 'Pixel 8',
          app_version: '1.4.0',
          track: [
            { lat: 28.6139, lng: 77.209, t: 0, acc: 6, alt: 215 },
            { lat: 28.6184, lng: 77.209, t: 150, acc: 8, alt: 217 },
          ],
        },
      },
      walk: {
        summary: 'Outdoor Walk (GPS track + steps)',
        value: {
          client_run_id: 'walk-2026-12-01-001',
          activity_type: 'walk',
          started_at: '2026-12-02T06:00:00.000Z',
          ended_at: '2026-12-02T06:30:00.000Z',
          duration_s: 1800,
          steps: 3400,
          track: [
            { lat: 28.6139, lng: 77.209, t: 0, acc: 5 },
            { lat: 28.6155, lng: 77.209, t: 600, acc: 7 },
          ],
        },
      },
      treadmill: {
        summary: 'Indoor Treadmill (no GPS track, room_id omitted)',
        value: {
          client_run_id: 'tm-2026-12-01-001',
          activity_type: 'treadmill',
          started_at: '2026-12-02T07:00:00.000Z',
          ended_at: '2026-12-02T07:20:00.000Z',
          duration_s: 1200,
          distance_m: 3000,
          source: 'manual',
          device_model: 'iPhone 15',
          app_version: '1.4.0',
        },
      },
    },
  })
  @ApiResponse({
    status: 202,
    description: 'Activity accepted for verification',
    type: SubmitActivityResponseDto,
  })
  @ApiResponse({
    status: 200,
    description: 'Idempotent replay returning existing submission summary',
    type: SubmitActivityResponseDto,
  })
  @ApiResponse({ status: 400, description: 'BAD_REQUEST: Invalid JSON or malformed gzip stream' })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED: Missing or invalid bearer token' })
  @ApiResponse({ status: 409, description: 'IDEMPOTENCY_CONFLICT or CLIENT_RUN_ID_TAKEN' })
  @ApiResponse({ status: 413, description: 'TRACK_TOO_LARGE: Body exceeds byte cap' })
  @ApiResponse({
    status: 415,
    description: 'UNSUPPORTED_MEDIA: Invalid Content-Type or Content-Encoding',
  })
  @ApiResponse({
    status: 422,
    description:
      'VALIDATION_FAILED | PACE_OUT_OF_RANGE | DISTANCE_TOO_LONG | DURATION_TOO_LONG | DAILY_CAP_REACHED',
  })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED: Pending activity cap exceeded' })
  @ApiResponse({
    status: 503,
    description: 'STORAGE_UNAVAILABLE: Object storage failed (sets Retry-After header)',
    headers: {
      'Retry-After': {
        description: 'Suggested retry delay in seconds',
        schema: { type: 'string', example: '30' },
      },
    },
  })
  async submitActivity(
    @Req() req: UploadRequest,
    @Res({ passthrough: true }) res: Response,
    @CurrentSubject() subject: CurrentSubject,
  ): Promise<SubmitActivityResponseDto> {
    const result = await this.uploadService.submit({
      rawBody: (req.body ?? {}) as Record<string, unknown>,
      idempotencyKeyHeader: req.headers['idempotency-key'],
      subject,
      meta: req.uploadMeta ?? { compressedBytes: 0, uncompressedBytes: 0 },
      traceIdHeader: req.headers['x-trace-id'],
    });
    res.status(result.httpStatus);
    return result.data;
  }

  // Must remain registered before @Get(':id') so "config" is never captured as an activity id
  @Get('config')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary:
      'Get server-driven activity tracking config (walk, run, treadmill limits, GPS, battery, countdown)',
  })
  @ApiResponse({ status: 200, type: ActivityConfigResponseDto })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  async getConfig(): Promise<ActivityConfigResponseDto> {
    return this.queryService.getConfig();
  }

  // Must remain registered before @Get(':id') so "summary" is never captured as an activity id
  @Get('summary')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Get verified activity summary for the authenticated user (users only)',
  })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date-time' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date-time' } })
  @ApiResponse({ status: 200, type: ActivitySummaryDto })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED: Guest callers forbidden' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED: Invalid date filter' })
  async getSummary(
    @CurrentSubject() subject: CurrentSubject,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<ActivitySummaryDto> {
    return this.queryService.getSummary(subject, from, to);
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'List activities for the authenticated user with keyset pagination (users only)',
  })
  @ApiQuery({ name: 'type', required: false, enum: ['run', 'walk', 'treadmill'] })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['pending', 'verified', 'needs_review', 'rejected', 'left'],
  })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date-time' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date-time' } })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiResponse({ status: 200, type: ActivityListResponseDto })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED: Guest callers forbidden' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED: Invalid filter or tampered cursor' })
  async listActivities(
    @CurrentSubject() subject: CurrentSubject,
    @Query('type') type?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<ActivityListResponseDto> {
    return this.queryService.listByOwner(subject, { type, status, from, to, limit, cursor });
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Get a single activity belonging to the authenticated caller (guest or user)',
  })
  @ApiParam({ name: 'id', example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @ApiResponse({
    status: 200,
    schema: {
      oneOf: [
        { $ref: getSchemaPath(ActivityDetailDto) },
        { $ref: getSchemaPath(ActivityNeedsReviewDto) },
      ],
    },
  })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  async getActivity(
    @Param('id') id: string,
    @CurrentSubject() subject: CurrentSubject,
  ): Promise<ActivityDetailDto | ActivityNeedsReviewDto> {
    return this.queryService.getById(id, subject);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Update activity title and note (owner only, users only; blocked for rejected)',
  })
  @ApiParam({ name: 'id', example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @ApiBody({ type: UpdateActivityDto })
  @ApiResponse({
    status: 200,
    schema: {
      oneOf: [
        { $ref: getSchemaPath(ActivityDetailDto) },
        { $ref: getSchemaPath(ActivityNeedsReviewDto) },
      ],
    },
  })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED: Guest callers forbidden' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED: Invalid title/note or rejected' })
  async updateActivity(
    @Param('id') id: string,
    @Body() dto: UpdateActivityDto,
    @CurrentSubject() subject: CurrentSubject,
  ): Promise<ActivityDetailDto | ActivityNeedsReviewDto> {
    return this.queryService.updateMetadata(id, subject, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Soft-delete an activity and remove its stored track object (users only, idempotent)',
  })
  @ApiParam({ name: 'id', example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @ApiResponse({ status: 204, description: 'Deleted (or already deleted)' })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED: Guest callers forbidden' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  async deleteActivity(
    @Param('id') id: string,
    @CurrentSubject() subject: CurrentSubject,
  ): Promise<void> {
    await this.queryService.softDelete(id, subject);
  }
}
