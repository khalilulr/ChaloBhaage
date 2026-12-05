import { Controller, Get, Logger, Param, Res, UseGuards } from '@nestjs/common';
import {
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
import { ActivityQueryService } from './activity-query.service';
import { InternalActivityDetailDto } from './dto/activity-read.dto';

@ApiTags('internal-activities')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal/activities')
export class InternalActivitiesController {
  private readonly logger = new Logger(InternalActivitiesController.name);

  constructor(private readonly queryService: ActivityQueryService) {}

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
