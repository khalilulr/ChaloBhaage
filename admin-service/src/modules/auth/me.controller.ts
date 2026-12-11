import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { AuthService } from './auth.service';

@ApiTags('Admin Auth')
@ApiBearerAuth()
@Controller()
@UseGuards(AdminJwtAuthGuard, RolesGuard)
export class MeController {
  constructor(private readonly authService: AuthService) {}

  @Get('me')
  @RequirePermission('me:read')
  @ApiOperation({ summary: 'Return current authenticated admin profile' })
  async getMe(@CurrentAdmin() admin: AuthenticatedAdmin) {
    return this.authService.getMe(admin.id);
  }
}
