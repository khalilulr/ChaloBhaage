import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { CreateStaffDto } from './dto/create-staff.dto';
import { StaffService } from './staff.service';

@ApiTags('Staff')
@ApiBearerAuth()
@Controller('staff')
@UseGuards(AdminJwtAuthGuard, RolesGuard)
export class StaffController {
  constructor(private readonly staffService: StaffService) {}

  @Get()
  @RequirePermission('staff:manage')
  @ApiOperation({ summary: 'List all admin staff accounts (super_admin only)' })
  async listStaff() {
    const items = await this.staffService.listStaff();
    return { items };
  }

  @Post()
  @RequirePermission('staff:manage')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new admin staff account (super_admin only)' })
  async createStaff(@Body() dto: CreateStaffDto) {
    return this.staffService.createStaff({
      email: dto.email,
      password: dto.password,
      role: dto.role,
    });
  }

  @Post(':id/deactivate')
  @RequirePermission('staff:manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Deactivate an admin account and revoke all its sessions' })
  async deactivateStaff(@Param('id') id: string, @CurrentAdmin() actor: AuthenticatedAdmin) {
    return this.staffService.deactivateStaff(id, actor.id);
  }
}
