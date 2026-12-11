import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ShopService } from './shop.service';

export class PurchaseItemDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  item_id!: string;
}

@ApiTags('shop')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('shop')
export class ShopController {
  constructor(private readonly shopService: ShopService) {}

  @Get('items')
  @ApiOperation({ summary: 'List available shop items' })
  getItems() {
    return this.shopService.getCatalogue();
  }

  @Get('owned')
  @ApiOperation({ summary: 'List items purchased by the authenticated user' })
  async getOwned(@CurrentSubject() subject: RequestSubject) {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired(
        'Registered user account is required to view owned items.',
      );
    }
    const items = await this.shopService.listOwned(subject.sub);
    return { items };
  }

  @Post('purchase')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Purchase a shop item atomically (users only)' })
  async purchase(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: PurchaseItemDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    const res = await this.shopService.purchase({
      owner_id: subject.sub,
      owner_type: subject.sub_type,
      item_id: dto.item_id,
      idempotency_key: idempotencyKey ?? '',
      trace_id: traceId,
    });

    return {
      purchase_id: res.purchase.id,
      item_id: res.purchase.item_id,
      item_type: res.purchase.item_type,
      price: res.purchase.price,
      ledger_id: res.purchase.ledger_id,
      balance: res.balance,
      replayed: res.replayed,
      purchased_at: res.purchase.created_at.toISOString(),
    };
  }
}
