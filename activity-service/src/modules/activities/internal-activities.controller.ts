import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AppException } from '../../common/errors/app.exception';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { StorageUnavailableError } from '../tracks/track-storage.interface';
import { ActivityPersistenceService } from './activity-persistence.service';
import { ActivityQueryService } from './activity-query.service';
import { InternalActivityDetailDto } from './dto/activity-read.dto';
import {
  SaveRoomPartialActivityDto,
  SaveRoomPartialActivityResponseDto,
} from './dto/submit-activity.dto';

@ApiTags('internal-activities')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal/activities')
export class InternalActivitiesController {
  private readonly logger = new Logger(InternalActivitiesController.name);

  constructor(
    private readonly queryService: ActivityQueryService,
    private readonly persistenceService: ActivityPersistenceService,
  ) {}

  @Post('room-partial')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Persist an idempotent partial room activity (status=left) on early leave',
  })
  @ApiBody({ type: SaveRoomPartialActivityDto })
  @ApiResponse({ status: 200, type: SaveRoomPartialActivityResponseDto })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  @ApiResponse({ status: 409, description: 'CLIENT_RUN_ID_TAKEN' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED' })
  async saveRoomPartial(
    @Body() body: SaveRoomPartialActivityDto,
  ): Promise<SaveRoomPartialActivityResponseDto> {
    if (!body || typeof body !== 'object') {
      throw AppException.badRequest('Request body must be a JSON object.');
    }
    const ownerId = typeof body.owner_id === 'string' ? body.owner_id.trim() : '';
    const clientRunId = typeof body.client_run_id === 'string' ? body.client_run_id.trim() : '';
    const roomId = typeof body.room_id === 'string' ? body.room_id.trim() : '';
    const startedAt = new Date(body.started_at);
    const endedAt = new Date(body.ended_at);
    if (!ownerId || !clientRunId || !roomId) {
      throw AppException.validationFailed('owner_id, client_run_id, and room_id are required.');
    }
    if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) {
      throw AppException.validationFailed('started_at and ended_at must be valid ISO dates.');
    }
    if (
      typeof body.duration_s !== 'number' ||
      !Number.isFinite(body.duration_s) ||
      body.duration_s < 0 ||
      typeof body.distance_m !== 'number' ||
      !Number.isFinite(body.distance_m) ||
      body.distance_m < 0
    ) {
      throw AppException.validationFailed(
        'duration_s and distance_m must be non-negative numbers.',
      );
    }
    const ownerType = body.owner_type === 'guest' ? 'guest' : 'user';
    const activityType = body.activity_type === 'walk' ? 'walk' : 'run';

    const result = await this.persistenceService.saveRoomPartialActivity({
      owner_id: ownerId,
      owner_type: ownerType,
      client_run_id: clientRunId,
      room_id: roomId,
      activity_type: activityType,
      started_at: startedAt,
      ended_at: endedAt,
      duration_s: body.duration_s,
      distance_m: body.distance_m,
      track: Array.isArray(body.track) ? body.track : undefined,
    });

    if (result.status === 'id-taken') {
      throw AppException.clientRunIdTaken();
    }

    return {
      activity_id: result.activity.id,
      status: result.activity.status,
      distance_m: result.activity.distance_m ?? 0,
      duration_s: result.activity.duration_s,
      replayed: result.status === 'replayed',
    };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Internal metadata and metrics lookup for peer services' })
  @ApiParam({ name: 'id', example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @ApiResponse({ status: 200, type: InternalActivityDetailDto })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  async getInternalActivity(@Param('id') id: string): Promise<InternalActivityDetailDto> {
    return this.queryService.getInternalById(id);
  }

  @Get(':id/track')
  @ApiOperation({ summary: 'Streams raw gzipped track JSON from object storage' })
  @ApiParam({ name: 'id', example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @ApiProduces('application/json')
  @ApiResponse({
    status: 200,
    description: 'Gzipped JSON track stream (Content-Encoding: gzip)',
  })
  @ApiResponse({ status: 401, description: 'UNAUTHORIZED' })
  @ApiResponse({
    status: 404,
    description: 'NOT_FOUND: Activity missing, deleted, or has no track',
  })
  @ApiResponse({ status: 503, description: 'STORAGE_UNAVAILABLE' })
  async streamInternalTrack(@Param('id') id: string, @Res() res: Response): Promise<void> {
    let stream;
    try {
      stream = await this.queryService.getInternalTrackStream(id);
    } catch (err) {
      if (err instanceof StorageUnavailableError) {
        throw AppException.storageUnavailable();
      }
      throw err;
    }

    res.status(200);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Encoding', 'gzip');

    stream.on('error', (err) => {
      this.logger.warn({ activity_id: id, err: err.message }, 'Error streaming track object');
      if (!res.headersSent) {
        res.status(503).json({
          data: null,
          error: {
            code: 'STORAGE_UNAVAILABLE',
            message: 'Failed streaming track object.',
            details: null,
            trace_id: '',
          },
        });
      } else {
        res.destroy(err);
      }
    });

    stream.pipe(res);
  }
}
