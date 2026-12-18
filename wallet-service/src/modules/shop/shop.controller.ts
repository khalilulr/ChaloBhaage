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
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { EquipItemDto, PurchaseItemDto } from './dto/shop.dto';
import { ShopService } from './shop.service';

export { PurchaseItemDto };

@ApiTags('shop')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('shop')
export class ShopController {
  constructor(private readonly shopService: ShopService) {}

  @Get('items')
  @ApiOperation({
    summary: 'List active shop items with per-user ownership and eligibility fields',
  })
  @ApiResponse({
    status: 200,
    description: 'Active items inside availability window ordered by sort_order.',
    schema: {
      example: {
        data: {
          version: 1,
          items: [
            {
              id: 'theme_dusk',
              type: 'card_theme',
              name: 'Dusk',
              description: 'Warm dusk gradient theme for your run share cards.',
              category: 'card_theme',
              price: 150,
              is_consumable: false,
              max_owned: 1,
              is_pro_only: false,
              sort_order: 10,
              preview: { icon_key: 'card_theme_dusk', colors: ['#2D1B4E', '#F97316'] },
              available_from: null,
              available_to: null,
              owned: false,
              owned_quantity: 0,
              can_buy: true,
              cannot_buy_reason: null,
            },
          ],
        },
        error: null,
      },
    },
  })
  getItems(@CurrentSubject() subject: RequestSubject) {
    return this.shopService.getCatalogue(subject);
  }

  @Get('owned')
  @ApiOperation({
    summary: 'List items owned by the authenticated user (consumables aggregated with quantity)',
  })
  @ApiResponse({
    status: 200,
    description: 'Owned items with equip state and aggregated consumable quantities.',
    schema: {
      example: {
        data: {
          items: [
            {
              id: 'pu_01J...',
              item_id: 'theme_dusk',
              item_type: 'card_theme',
              price: 150,
              purchased_at: '2026-12-18T10:00:00.000Z',
              name: 'Dusk',
              description: 'Warm dusk gradient theme for your run share cards.',
              category: 'card_theme',
              preview: { icon_key: 'card_theme_dusk', colors: ['#2D1B4E', '#F97316'] },
              is_consumable: false,
              quantity: 1,
              equipped: true,
              equippable: true,
            },
          ],
        },
        error: null,
      },
    },
  })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED for guests.' })
  async getOwned(@CurrentSubject() subject: RequestSubject) {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired(
        'Registered user account is required to view owned items.',
      );
    }
    const items = await this.shopService.listOwned(subject.sub);
    return { items };
  }

  @Put('owned/:item_id/equip')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Equip or un-equip an owned non-consumable item (users only)',
  })
  @ApiResponse({
    status: 200,
    description: 'Updated list of owned items.',
  })
  @ApiResponse({
    status: 403,
    description: 'ACCOUNT_REQUIRED (guests) or ITEM_NOT_OWNED.',
  })
  @ApiResponse({ status: 404, description: 'ITEM_NOT_FOUND.' })
  @ApiResponse({ status: 422, description: 'ITEM_NOT_EQUIPPABLE (e.g. consumables).' })
  async equipOwned(
    @CurrentSubject() subject: RequestSubject,
    @Param('item_id') itemId: string,
    @Body() dto: EquipItemDto,
  ) {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired('Registered user account is required to equip items.');
    }
    const items = await this.shopService.equipItem(subject.sub, itemId, dto.equipped);
    return { items };
  }

  @Post('purchase')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Purchase a shop item atomically (users only)' })
  @ApiResponse({
    status: 200,
    description: 'Purchase succeeded (or replayed idempotently).',
    schema: {
      example: {
        data: {
          purchase_id: 'pu_01J...',
          item_id: 'theme_dusk',
          item_type: 'card_theme',
          category: 'card_theme',
          price: 150,
          ledger_id: 'l_01J...',
          balance: 350,
          balance_before: 500,
          balance_after: 350,
          replayed: false,
          purchased_at: '2026-12-18T10:00:00.000Z',
          item: {
            id: 'theme_dusk',
            type: 'card_theme',
            name: 'Dusk',
            description: 'Warm dusk gradient theme for your run share cards.',
            category: 'card_theme',
            price: 150,
            is_consumable: false,
            max_owned: 1,
            is_pro_only: false,
            sort_order: 10,
            preview: { icon_key: 'card_theme_dusk', colors: ['#2D1B4E', '#F97316'] },
            available_from: null,
            available_to: null,
            owned: true,
            owned_quantity: 1,
            can_buy: false,
            cannot_buy_reason: 'owned',
          },
        },
        error: null,
      },
    },
  })
  @ApiResponse({
    status: 402,
    description: 'INSUFFICIENT_COINS (includes details.shortfall, available, required).',
  })
  @ApiResponse({
    status: 403,
    description: 'ACCOUNT_REQUIRED (guests) or PRO_REQUIRED (non-Pro user on Pro-only item).',
  })
  @ApiResponse({ status: 404, description: 'ITEM_NOT_FOUND.' })
  @ApiResponse({
    status: 409,
    description: 'ALREADY_OWNED, MAX_REACHED, ITEM_UNAVAILABLE, or IDEMPOTENCY_CONFLICT.',
  })
  @ApiResponse({ status: 422, description: 'IDEMPOTENCY_KEY_REQUIRED.' })
  async purchase(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: PurchaseItemDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    const res = await this.shopService.purchase({
      owner_id: subject.sub,
      owner_type: subject.sub_type,
      is_pro: subject.premium,
      item_id: dto.item_id,
      idempotency_key: idempotencyKey ?? '',
      trace_id: traceId,
    });

    return {
      purchase_id: res.purchase.id,
      item_id: res.purchase.item_id,
      item_type: res.purchase.item_type,
      category: res.category,
      price: res.purchase.price,
      ledger_id: res.purchase.ledger_id,
      balance: res.balance,
      balance_before: res.balance_before,
      balance_after: res.balance_after,
      replayed: res.replayed,
      purchased_at: res.purchase.created_at.toISOString(),
      item: res.item,
    };
  }
}
