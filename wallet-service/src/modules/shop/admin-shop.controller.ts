import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AdminRoles } from '../../common/decorators/admin-roles.decorator';
import { AppException } from '../../common/errors/app.exception';
import { AdminActor, AdminGuard } from '../../common/guards/admin.guard';
import { AdminCreateShopItemDto, AdminUpdateShopItemDto } from './dto/shop.dto';
import { ShopService } from './shop.service';

@ApiTags('admin')
@ApiSecurity('internal-token')
@ApiHeader({ name: 'X-Admin-Id', required: true })
@ApiHeader({ name: 'X-Admin-Role', required: true, enum: ['support', 'super_admin'] })
@UseGuards(AdminGuard)
@Controller('admin/shop/items')
export class AdminShopController {
  constructor(private readonly shopService: ShopService) {}

  @Get()
  @AdminRoles('support', 'super_admin')
  @ApiOperation({
    summary: 'List all shop catalogue items (including inactive) and recent changes',
  })
  @ApiResponse({
    status: 200,
    description: 'All shop items ordered by sort_order with audit trail.',
  })
  async listItems() {
    return this.shopService.adminListItems();
  }

  @Post()
  @AdminRoles('super_admin')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new shop item (super_admin only)' })
  @ApiResponse({
    status: 201,
    description: 'Created shop item.',
  })
  @ApiResponse({
    status: 403,
    description: 'ADMIN_ROLE_REQUIRED when caller is not super_admin.',
  })
  async createItem(
    @Body() dto: AdminCreateShopItemDto,
    @Req() req: Request & { adminActor?: AdminActor },
  ) {
    const actor = req.adminActor;
    if (!actor) {
      throw AppException.adminRoleRequired();
    }
    return this.shopService.adminCreateItem(dto, actor);
  }

  @Patch(':id')
  @AdminRoles('support', 'super_admin')
  @ApiOperation({
    summary: 'Update a shop item (only super_admin can change prices or Pro requirement)',
  })
  @ApiResponse({
    status: 200,
    description: 'Updated shop item.',
  })
  @ApiResponse({
    status: 403,
    description: 'ADMIN_ROLE_REQUIRED if support tries to alter price or is_pro_only.',
  })
  @ApiResponse({
    status: 404,
    description: 'ITEM_NOT_FOUND.',
  })
  async updateItem(
    @Param('id') id: string,
    @Body() dto: AdminUpdateShopItemDto,
    @Req() req: Request & { adminActor?: AdminActor },
  ) {
    const actor = req.adminActor;
    if (!actor) {
      throw AppException.adminRoleRequired();
    }
    return this.shopService.adminUpdateItem(id, dto, actor);
  }
}
