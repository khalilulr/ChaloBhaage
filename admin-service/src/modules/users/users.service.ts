import { Injectable } from '@nestjs/common';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { DownstreamClient } from '../../downstream/downstream.client';
import {
  AdjustCoinsDto,
  GrantPremiumDto,
  RevokePremiumDto,
  UnblockLevelsDto,
} from './dto/users.dto';

@Injectable()
export class UsersService {
  constructor(private readonly downstream: DownstreamClient) {}

  async unblockLevels(
    admin: AuthenticatedAdmin,
    userId: string,
    dto: UnblockLevelsDto,
    traceId?: string,
  ) {
    return this.downstream.request({
      service: 'verification',
      method: 'POST',
      path: `/internal/users/${encodeURIComponent(userId)}/unblock-levels`,
      admin,
      body: { note: dto.note },
      traceId,
    });
  }

  async adjustCoins(
    admin: AuthenticatedAdmin,
    userId: string,
    dto: AdjustCoinsDto,
    traceId?: string,
    idempotencyKey?: string,
  ) {
    return this.downstream.request({
      service: 'wallet',
      method: 'POST',
      path: `/admin/wallets/${encodeURIComponent(userId)}/adjust`,
      admin,
      body: {
        delta: dto.delta,
        note: dto.note,
        ...(dto.owner_type ? { owner_type: dto.owner_type } : {}),
      },
      traceId,
      idempotencyKey,
    });
  }

  async grantPremium(
    admin: AuthenticatedAdmin,
    userId: string,
    dto: GrantPremiumDto,
    traceId?: string,
  ) {
    return this.downstream.request({
      service: 'subscription',
      method: 'POST',
      path: `/internal/users/${encodeURIComponent(userId)}/grant-premium`,
      admin,
      body: { days: dto.days, note: dto.note },
      traceId,
    });
  }

  async revokePremium(
    admin: AuthenticatedAdmin,
    userId: string,
    dto: RevokePremiumDto,
    traceId?: string,
  ) {
    return this.downstream.request({
      service: 'subscription',
      method: 'POST',
      path: `/internal/users/${encodeURIComponent(userId)}/revoke-premium`,
      admin,
      body: { note: dto.note },
      traceId,
    });
  }
}
