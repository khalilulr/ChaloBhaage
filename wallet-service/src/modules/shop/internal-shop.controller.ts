import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AppException } from '../../common/errors/app.exception';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { ReleaseConsumableDto, UseConsumableDto } from './dto/shop.dto';
import { ShopService } from './shop.service';

@ApiTags('internal')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal/consumables')
export class InternalShopController {
  constructor(private readonly shopService: ShopService) {}

  @Get(':item_id/inventory')
  @ApiOperation({
    summary: 'Read authoritative consumable price and remaining quantity for an owner',
  })
  @ApiResponse({
    status: 200,
    description: 'Shop item price, active flag, and owner remaining inventory.',
    schema: {
      example: {
        data: {
          shop_item_id: 'streak_freeze',
          price: 100,
          is_active: true,
          is_consumable: true,
          available: 2,
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 404, description: 'ITEM_NOT_FOUND.' })
  async getInventory(@Param('item_id') itemId: string, @Query('owner_id') ownerId?: string) {
    return this.shopService.getConsumableInventory(itemId, ownerId);
  }

  @Post('use')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({
    summary: 'Consume an owned consumable item (e.g. streak_freeze) with audit record',
  })
  @ApiResponse({
    status: 200,
    description: 'Consumable decremented and audited.',
    schema: {
      example: {
        data: {
          usage_id: 'cu_01J...',
          owner_id: 'usr_123',
          item_id: 'streak_freeze',
          quantity_used: 1,
          remaining_quantity: 2,
          replayed: false,
        },
        error: null,
      },
    },
  })
  @ApiResponse({
    status: 409,
    description: 'INSUFFICIENT_CONSUMABLES or IDEMPOTENCY_CONFLICT.',
  })
  async useConsumable(
    @Body() dto: UseConsumableDto,
    @Headers('idempotency-key') idempotencyHeader?: string,
  ) {
    const h = typeof idempotencyHeader === 'string' ? idempotencyHeader.trim() : '';
    const b = typeof dto.idempotency_key === 'string' ? dto.idempotency_key.trim() : '';
    if (h && b && h !== b) {
      throw AppException.validationFailed(
        'Conflicting Idempotency-Key header and idempotency_key body values.',
      );
    }
    const key = h || b;
    if (!key) {
      throw AppException.idempotencyKeyRequired();
    }

    return this.shopService.consumeConsumable({
      owner_id: dto.owner_id,
      item_id: dto.item_id ?? 'streak_freeze',
      quantity: dto.quantity ?? 1,
      ref_id: dto.ref_id,
      idempotency_key: key,
      reason: dto.reason,
    });
  }

  @Post('release')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({
    summary: 'Compensating rollback of a previous consumable use by idempotency_key',
  })
  @ApiResponse({ status: 200, description: 'Usage marked reverted (idempotent).' })
  async releaseConsumable(
    @Body() dto: ReleaseConsumableDto,
    @Headers('idempotency-key') idempotencyHeader?: string,
  ) {
    const h = typeof idempotencyHeader === 'string' ? idempotencyHeader.trim() : '';
    const b = typeof dto.idempotency_key === 'string' ? dto.idempotency_key.trim() : '';
    const key = h || b;
    if (!key) {
      throw AppException.idempotencyKeyRequired();
    }
    return this.shopService.releaseConsumable({
      idempotency_key: key,
      reason: dto.reason,
    });
  }
}

@ApiTags('internal')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal/shop')
export class InternalShopQueryController {
  constructor(private readonly shopService: ShopService) {}

  @Get('items')
  @ApiOperation({ summary: 'Internal read-only shop catalogue items (for share themes/config)' })
  @ApiResponse({ status: 200, description: 'List of shop items optionally filtered by category.' })
  async listItems(@Query('category') category?: string) {
    return this.shopService.listInternalShopItems(category);
  }

  @Get('owned')
  @ApiOperation({ summary: 'Internal read-only owned items for a user' })
  @ApiResponse({ status: 200, description: 'Owned and equipped items for the owner.' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED when owner_id is missing.' })
  async listOwned(@Query('owner_id') ownerId?: string) {
    const trimmed = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!trimmed) {
      throw AppException.validationFailed('Query parameter owner_id is required.');
    }
    const items = await this.shopService.listOwned(trimmed);
    return { items };
  }
}
