import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuditRead } from '../../common/decorators/audit.decorator';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import {
  AdjustCoinsDto,
  GrantPremiumDto,
  RevokePremiumDto,
  UnblockLevelsDto,
} from './dto/users.dto';
import { UsersService } from './users.service';

@ApiTags('Users')
@ApiBearerAuth()
@Controller('users')
@UseGuards(AdminJwtAuthGuard, RolesGuard)
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get(':id')
  @RequirePermission('users:read')
  @AuditRead('id')
  @ApiOperation({
    summary: 'Aggregate user risk profile, wallet, progression, and subscription (best-effort)',
  })
  async getUserAggregate(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('id') id: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.usersService.getUserAggregate(admin, id, traceId);
  }

  @Post(':id/unblock-levels')
  @RequirePermission('users:unblock-levels')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Unblock progression levels for a user via verification-service' })
  async unblockLevels(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('id') id: string,
    @Body() dto: UnblockLevelsDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.usersService.unblockLevels(admin, id, dto, traceId);
  }

  @Post(':id/adjust-coins')
  @RequirePermission('users:adjust-coins')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Adjust user wallet coins via wallet-service' })
  async adjustCoins(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('id') id: string,
    @Body() dto: AdjustCoinsDto,
    @Headers('x-trace-id') traceId?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.usersService.adjustCoins(admin, id, dto, traceId, idempotencyKey);
  }

  @Post(':id/grant-premium')
  @RequirePermission('users:grant-premium')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Grant premium subscription to a user (super_admin only)' })
  async grantPremium(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('id') id: string,
    @Body() dto: GrantPremiumDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.usersService.grantPremium(admin, id, dto, traceId);
  }

  @Post(':id/revoke-premium')
  @RequirePermission('users:revoke-premium')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke premium subscription from a user (super_admin only)' })
  async revokePremium(
    @CurrentAdmin() admin: AuthenticatedAdmin,
    @Param('id') id: string,
    @Body() dto: RevokePremiumDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.usersService.revokePremium(admin, id, dto, traceId);
  }
}
