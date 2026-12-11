import { Injectable } from '@nestjs/common';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { DownstreamClient } from '../../downstream/downstream.client';
import {
  AdjustCoinsDto,
  GrantPremiumDto,
  RevokePremiumDto,
  UnblockLevelsDto,
} from './dto/users.dto';

export type AggregatedSection<T = unknown> = { status: 'ok'; data: T } | { status: 'unavailable' };

export interface UserAggregateResult {
  user_id: string;
  risk_profile: AggregatedSection;
  wallet: AggregatedSection;
  progression: AggregatedSection;
  subscription: AggregatedSection;
}

@Injectable()
export class UsersService {
  constructor(private readonly downstream: DownstreamClient) {}

  async getUserAggregate(
    admin: AuthenticatedAdmin,
    userId: string,
    traceId?: string,
  ): Promise<UserAggregateResult> {
    const encodedId = encodeURIComponent(userId);
    const [riskRes, walletRes, progressionRes, subscriptionRes] = await Promise.allSettled([
      this.downstream.request({
        service: 'verification',
        method: 'GET',
        path: `/admin/users/${encodedId}/risk-profile`,
        admin,
        traceId,
      }),
      this.downstream.request({
        service: 'wallet',
        method: 'GET',
        path: `/admin/wallets/${encodedId}`,
        admin,
        traceId,
      }),
      this.downstream.request({
        service: 'progression',
        method: 'GET',
        path: `/internal/users/${encodedId}/progress`,
        admin,
        traceId,
      }),
      this.downstream.request({
        service: 'subscription',
        method: 'GET',
        path: `/admin/subscriptions/${encodedId}`,
        admin,
        traceId,
      }),
    ]);

    return {
      user_id: userId,
      risk_profile: toSection(riskRes),
      wallet: toSection(walletRes),
      progression: toSection(progressionRes),
      subscription: toSection(subscriptionRes),
    };
  }

  async unblockLevels(
    admin: AuthenticatedAdmin,
    userId: string,
    dto: UnblockLevelsDto,
    traceId?: string,
  ) {
    return this.downstream.request({
      service: 'verification',
      method: 'POST',
      path: `/admin/users/${encodeURIComponent(userId)}/unblock-levels`,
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
      path: '/admin/subscriptions/grant',
      admin,
      body: { user_id: userId, days: dto.days, note: dto.note },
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
      path: '/admin/subscriptions/revoke',
      admin,
      body: { user_id: userId, note: dto.note },
      traceId,
    });
  }
}

function toSection<T>(settled: PromiseSettledResult<T>): AggregatedSection<T> {
  if (settled.status === 'fulfilled') {
    return { status: 'ok', data: settled.value };
  }
  return { status: 'unavailable' };
}
