import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { ConfigProxyService } from './config-proxy.service';
import {
  ConfigListQueryDto,
  PublishConfigDto,
  RollbackConfigDto,
  ValidateConfigDto,
} from './dto/config-proxy.dto';

@ApiTags('Config')
@ApiBearerAuth()
@Controller('config')
@UseGuards(AdminJwtAuthGuard, RolesGuard)
export class ConfigProxyController {
  constructor(private readonly configProxy: ConfigProxyService) {}

  @Get('draft')
  @RequirePermission('config:read')
  @ApiOperation({ summary: 'Read current config draft from config-service' })
  async getDraft(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.configProxy.getDraft(admin, traceId);
  }

  @Put(':section')
  @RequirePermission('config:write')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update a draft config section on config-service' })
  async updateSection(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('section') section: string,
    @Body() body: Record<string, unknown>,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.configProxy.updateSection(admin, section, body, traceId);
  }

  @Post('validate')
  @RequirePermission('config:write')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validate draft config on config-service' })
  async validate(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Body() dto: ValidateConfigDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.configProxy.validate(admin, dto, traceId);
  }

  @Post('publish')
  @RequirePermission('config:write')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Publish draft config on config-service' })
  async publish(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Body() dto: PublishConfigDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.configProxy.publish(admin, dto, traceId);
  }

  @Get('versions')
  @RequirePermission('config:read')
  @ApiOperation({ summary: 'List published config versions from config-service' })
  async getVersions(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Query() query: ConfigListQueryDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.configProxy.getVersions(admin, query, traceId);
  }

  @Post('rollback')
  @RequirePermission('config:write')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rollback config to a previous version on config-service' })
  async rollback(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Body() dto: RollbackConfigDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.configProxy.rollback(admin, dto, traceId);
  }

  @Get('audit')
  @RequirePermission('config:read')
  @ApiOperation({ summary: 'List config audit entries from config-service' })
  async getAudit(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Query() query: ConfigListQueryDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.configProxy.getAudit(admin, query, traceId);
  }
}
