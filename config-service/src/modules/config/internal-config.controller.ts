import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AppException } from '../../common/errors/app.exception';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { ConfigLifecycleService } from './config-lifecycle.service';

@ApiTags('internal-config')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal/config')
export class InternalConfigController {
  constructor(private readonly configService: ConfigLifecycleService) {}

  @Get('snapshot')
  @ApiOperation({ summary: 'Fetch effective config snapshot (latest or specific version)' })
  @ApiQuery({ name: 'version', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Effective config snapshot' })
  @ApiResponse({ status: 401, description: 'Missing or invalid X-Internal-Token' })
  @ApiResponse({ status: 404, description: 'Effective version not found' })
  async getSnapshot(@Query('version') versionParam?: string) {
    if (versionParam !== undefined && versionParam !== '') {
      const parsed = Number(versionParam);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw AppException.validationFailed('Invalid version query parameter.', [
          {
            field: 'version',
            rule: 'positive_integer',
            message: 'version must be an integer >= 1.',
          },
        ]);
      }
      const row = await this.configService.getEffectiveVersion(parsed);
      if (!row) {
        throw AppException.notFound(`Effective config version ${parsed}`);
      }
      return {
        version: row.version,
        effective_at: row.effective_at.toISOString(),
        snapshot: row.snapshot,
      };
    }

    const active = await this.configService.getActiveVersion();
    if (!active) {
      throw AppException.notFound('Active config version');
    }
    return {
      version: active.version,
      effective_at: active.effective_at.toISOString(),
      snapshot: active.snapshot,
    };
  }

  @Get('version')
  @ApiOperation({ summary: 'Fetch latest effective config version metadata' })
  @ApiResponse({ status: 200, description: 'Latest effective config version' })
  @ApiResponse({ status: 401, description: 'Missing or invalid X-Internal-Token' })
  async getVersion() {
    const active = await this.configService.getActiveVersion();
    if (!active) {
      throw AppException.notFound('Active config version');
    }
    return {
      version: active.version,
      effective_at: active.effective_at.toISOString(),
      announced_at: active.announced_at ? active.announced_at.toISOString() : null,
    };
  }
}
