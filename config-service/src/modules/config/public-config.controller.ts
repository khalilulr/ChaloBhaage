import { Controller, Get, Headers, HttpStatus, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AppException } from '../../common/errors/app.exception';
import { ConfigSnapshot } from '../../domain/config-snapshot.types';
import { ConfigLifecycleService } from './config-lifecycle.service';

function matchesIfNoneMatch(headerValue: string | undefined, version: number): boolean {
  if (!headerValue) {
    return false;
  }
  const target = String(version);
  return headerValue
    .split(',')
    .map((part) => part.trim())
    .some((candidate) => {
      if (candidate === '*') {
        return true;
      }
      const normalized = candidate.replace(/^W\//i, '').replace(/^"|"$/g, '');
      return normalized === target;
    });
}

@ApiTags('config')
@Controller('config')
export class PublicConfigController {
  constructor(private readonly configService: ConfigLifecycleService) {}

  @Get()
  @ApiOperation({ summary: 'Get active public gameplay and shop configuration' })
  @ApiHeader({ name: 'If-None-Match', required: false, description: 'Cached ETag value' })
  @ApiResponse({ status: 200, description: 'Active public config with ETag and Cache-Control' })
  @ApiResponse({ status: 304, description: 'Not Modified when If-None-Match matches ETag' })
  async getPublicConfig(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const active = await this.configService.getActiveVersion();
    if (!active) {
      throw AppException.notFound('Active config');
    }

    const etag = `"${active.version}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=60');

    if (matchesIfNoneMatch(ifNoneMatch, active.version)) {
      res.status(HttpStatus.NOT_MODIFIED);
      return;
    }

    const snapshot = active.snapshot as unknown as ConfigSnapshot;
    return {
      version: active.version,
      coin_skip_ceiling: snapshot.settings.coin_skip_ceiling,
      premium_only_last_levels: snapshot.settings.premium_only_last_levels,
      max_levels_per_skip: snapshot.settings.max_levels_per_skip,
      tie_window_m: snapshot.settings.tie_window_m,
      disconnect_hold_s: snapshot.settings.disconnect_hold_s,
      shop_items: snapshot.shop_items,
    };
  }
}
