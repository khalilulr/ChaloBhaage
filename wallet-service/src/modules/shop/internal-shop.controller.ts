import { Body, Controller, Headers, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AppException } from '../../common/errors/app.exception';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { UseConsumableDto } from './dto/shop.dto';
import { ShopService } from './shop.service';

@ApiTags('internal')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal/consumables')
export class InternalShopController {
  constructor(private readonly shopService: ShopService) {}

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
}
