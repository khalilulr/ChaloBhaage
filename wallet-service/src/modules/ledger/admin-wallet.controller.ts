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
import { AppConfig } from '../../common/config/app.config';
import { AdminRoles } from '../../common/decorators/admin-roles.decorator';
import { AppException } from '../../common/errors/app.exception';
import { AdminActor, AdminGuard } from '../../common/guards/admin.guard';
import { generateLedgerId } from '../../common/ids/generate-id';
import { computeRequestFingerprint } from '../../domain';
import { AdminAdjustDto } from './dto/wallet.dto';
import { LedgerService } from './ledger.service';
import { WalletQueryService } from './wallet-query.service';

@ApiTags('admin')
@ApiSecurity('internal-token')
@ApiHeader({ name: 'X-Admin-Id', required: true })
@ApiHeader({ name: 'X-Admin-Role', required: true, enum: ['support', 'super_admin'] })
@UseGuards(AdminGuard)
@Controller('admin')
export class AdminWalletController {
  constructor(
    private readonly appConfig: AppConfig,
    private readonly ledgerService: LedgerService,
    private readonly walletQuery: WalletQueryService,
  ) {}

  @Get('wallets/:owner_id')
  @AdminRoles('support', 'super_admin')
  @ApiOperation({ summary: 'Inspect wallet balances, holds, baselines, tiers, and recent ledger' })
  async getWallet(@Param('owner_id') ownerId: string) {
    return this.walletQuery.getDetailedWallet(ownerId);
  }

  @Post('wallets/:owner_id/adjust')
  @AdminRoles('support', 'super_admin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Manual wallet balance adjustment (support capped, super_admin uncapped)',
  })
  async adjustWallet(
    @Param('owner_id') ownerId: string,
    @Body() dto: AdminAdjustDto,
    @Req() req: Request & { adminActor?: AdminActor },
    @Headers('idempotency-key') idempotencyHeader?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    const actor = req.adminActor;
    if (!actor) {
      throw AppException.adminRoleRequired();
    }

    if (dto.delta === 0) {
      throw AppException.validationFailed('Adjustment delta must be non-zero.', [
        { field: 'delta', rule: 'NON_ZERO', message: 'delta must not be 0' },
      ]);
    }

    const trimmedNote = typeof dto.note === 'string' ? dto.note.trim() : '';
    if (trimmedNote.length === 0) {
      throw AppException.noteRequired();
    }
    if (trimmedNote.length < 5 || trimmedNote.length > 500) {
      throw AppException.validationFailed('Admin note must be between 5 and 500 characters.', [
        { field: 'note', rule: 'LENGTH', message: 'note must be 5..500 characters' },
      ]);
    }

    const absAmount = Math.abs(dto.delta);
    if (absAmount > this.appConfig.adjustSupportMax && actor.role !== 'super_admin') {
      throw AppException.adminRoleRequired(
        `Adjustments above ${this.appConfig.adjustSupportMax} require super_admin role.`,
      );
    }

    const trimmedKey = typeof idempotencyHeader === 'string' ? idempotencyHeader.trim() : '';
    const idempotencyKey = trimmedKey
      ? `admin_adj:${ownerId}:${trimmedKey}`
      : `admin_adj:${ownerId}:${generateLedgerId()}`;

    const ownerType = dto.owner_type ?? 'user';
    const meta = {
      admin_id: actor.admin_id,
      admin_role: actor.role,
      note: trimmedNote,
    };
    const fingerprint = computeRequestFingerprint({
      op: 'admin_adjust',
      owner_id: ownerId,
      owner_type: ownerType,
      delta: dto.delta,
      note: trimmedNote,
    });

    const res =
      dto.delta > 0
        ? await this.ledgerService.credit({
            owner_id: ownerId,
            owner_type: ownerType,
            amount: absAmount,
            reason: 'adjustment',
            ref_id: null,
            idempotency_key: idempotencyKey,
            meta,
            trace_id: traceId,
            fingerprint_override: fingerprint,
          })
        : await this.ledgerService.debit({
            owner_id: ownerId,
            owner_type: ownerType,
            amount: absAmount,
            reason: 'adjustment',
            ref_id: null,
            idempotency_key: idempotencyKey,
            meta,
            trace_id: traceId,
            internal: true,
            fingerprint_override: fingerprint,
          });

    return {
      ledger_id: res.ledger.id,
      owner_id: res.ledger.owner_id,
      delta: res.ledger.delta,
      reason: res.ledger.reason,
      balance: res.balance,
      replayed: res.replayed,
      at: res.ledger.created_at.toISOString(),
    };
  }

  @Get('reconciliation')
  @AdminRoles('support', 'super_admin')
  @ApiOperation({ summary: 'List latest nightly reconciliation runs' })
  async getReconciliationRuns() {
    const runs = await this.walletQuery.listReconciliationRuns();
    return { runs };
  }
}
