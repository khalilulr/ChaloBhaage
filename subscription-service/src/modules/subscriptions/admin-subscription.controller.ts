import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AdminRoles } from '../../common/decorators/admin-roles.decorator';
import { AppException } from '../../common/errors/app.exception';
import { AdminActor, AdminGuard } from '../../common/guards/admin.guard';
import { AdminGrantDto, AdminRevokeDto } from './dto/subscription.dto';
import { SubscriptionPersistenceService } from './subscription-persistence.service';
import { SubscriptionQueryService } from './subscription-query.service';

@ApiTags('admin')
@ApiSecurity('internal-token')
@ApiHeader({ name: 'X-Admin-Id', required: true })
@ApiHeader({ name: 'X-Admin-Role', required: true, enum: ['support', 'super_admin'] })
@UseGuards(AdminGuard)
@Controller('admin')
export class AdminSubscriptionController {
  constructor(
    private readonly persistenceService: SubscriptionPersistenceService,
    private readonly queryService: SubscriptionQueryService,
  ) {}

  @Post('subscriptions/grant')
  @AdminRoles('support', 'super_admin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Grant admin premium subscription days to a user' })
  async grant(
    @Body() dto: AdminGrantDto,
    @Req() req: Request & { adminActor?: AdminActor },
    @Headers('x-trace-id') traceId?: string,
  ) {
    if (!req.adminActor) {
      throw AppException.adminRoleRequired();
    }
    return this.persistenceService.adminGrant({
      userId: dto.user_id,
      days: dto.days,
      note: dto.note,
      actor: req.adminActor,
      traceId,
    });
  }

  @Post('subscriptions/revoke')
  @AdminRoles('support', 'super_admin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke all active/grace subscriptions for a user' })
  async revoke(
    @Body() dto: AdminRevokeDto,
    @Req() req: Request & { adminActor?: AdminActor },
    @Headers('x-trace-id') traceId?: string,
  ) {
    if (!req.adminActor) {
      throw AppException.adminRoleRequired();
    }
    return this.persistenceService.adminRevoke({
      userId: dto.user_id,
      note: dto.note,
      actor: req.adminActor,
      traceId,
    });
  }

  @Get('subscriptions/:user_id')
  @AdminRoles('support', 'super_admin')
  @ApiOperation({ summary: 'Inspect user premium status, subscriptions, and receipts' })
  async getUserSubscriptions(@Param('user_id') userId: string) {
    return this.queryService.getAdminUserSubscriptions(userId);
  }
}
