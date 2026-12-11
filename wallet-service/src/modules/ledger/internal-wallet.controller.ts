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
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AppException } from '../../common/errors/app.exception';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { buildLedgerIdempotencyKey } from '../../domain';
import { InternalDebitDto, InternalEstimateDto, InternalRefundDto } from './dto/wallet.dto';
import { LedgerService } from './ledger.service';
import { WalletQueryService } from './wallet-query.service';

function resolveIdempotencyKey(headerVal?: string, bodyVal?: string): string {
  const h = typeof headerVal === 'string' ? headerVal.trim() : '';
  const b = typeof bodyVal === 'string' ? bodyVal.trim() : '';
  if (h && b && h !== b) {
    throw AppException.validationFailed(
      'Conflicting Idempotency-Key header and idempotency_key body values.',
    );
  }
  const key = h || b;
  if (!key) {
    throw AppException.idempotencyKeyRequired();
  }
  return key;
}

@ApiTags('internal')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal')
export class InternalWalletController {
  constructor(
    private readonly ledgerService: LedgerService,
    private readonly walletQuery: WalletQueryService,
  ) {}

  @Post('debit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Atomic internal coin debit (level_skip only; users only)' })
  async debit(
    @Body() dto: InternalDebitDto,
    @Headers('idempotency-key') idempotencyHeader?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    if (dto.owner_type !== 'user') {
      throw AppException.accountRequired('Guests cannot be debited.');
    }

    const rawKey = resolveIdempotencyKey(idempotencyHeader, dto.idempotency_key);
    const scopedKey = buildLedgerIdempotencyKey({
      kind: 'api',
      owner_id: dto.owner_id,
      key: rawKey,
    });

    const res = await this.ledgerService.debit({
      owner_id: dto.owner_id,
      owner_type: dto.owner_type,
      amount: dto.amount,
      reason: dto.reason,
      ref_id: dto.ref_id ?? null,
      idempotency_key: scopedKey,
      trace_id: traceId,
      internal: true,
    });

    return {
      ledger_id: res.ledger.id,
      owner_id: res.ledger.owner_id,
      delta: res.ledger.delta,
      reason: res.ledger.reason,
      ref_id: res.ledger.ref_id,
      balance: res.balance,
      replayed: res.replayed,
      at: res.ledger.created_at.toISOString(),
    };
  }

  @Post('refund')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refund a previously debited internal reference once only' })
  async refund(
    @Body() dto: InternalRefundDto,
    @Headers('idempotency-key') idempotencyHeader?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    const rawKey = resolveIdempotencyKey(idempotencyHeader, dto.idempotency_key);
    const scopedKey = buildLedgerIdempotencyKey({
      kind: 'api',
      owner_id: dto.owner_id,
      key: rawKey,
    });

    const res = await this.ledgerService.refund({
      owner_id: dto.owner_id,
      owner_type: dto.owner_type ?? 'user',
      ref_id: dto.ref_id,
      amount: dto.amount,
      idempotency_key: scopedKey,
      trace_id: traceId,
    });

    return {
      ledger_id: res.ledger.id,
      owner_id: res.ledger.owner_id,
      delta: res.ledger.delta,
      reason: res.ledger.reason,
      ref_id: res.ledger.ref_id,
      balance: res.balance,
      replayed: res.replayed,
      at: res.ledger.created_at.toISOString(),
    };
  }

  @Get('wallets/:owner_id')
  @ApiOperation({ summary: 'Read wallet summary and balances for an owner (internal)' })
  async getWallet(@Param('owner_id') ownerId: string) {
    return this.walletQuery.getDetailedWallet(ownerId);
  }

  @Post('estimate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Dry-run coin calculation without writing to DB' })
  async estimate(@Body() dto: InternalEstimateDto) {
    return this.walletQuery.estimateActivityCoins({
      owner_id: dto.owner_id,
      type: dto.type,
      distance_m: dto.distance_m,
      duration_s: dto.duration_s,
      avg_pace_s_per_km: dto.avg_pace_s_per_km,
    });
  }
}
