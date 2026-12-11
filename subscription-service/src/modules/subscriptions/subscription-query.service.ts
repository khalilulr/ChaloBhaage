import { Injectable } from '@nestjs/common';
import {
  isQualifyingSubscription,
  recomputePremium,
  SubscriptionStatus,
  SubscriptionStore,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { SubscriptionDto, toSubscriptionDto } from './subscription-persistence.service';

export interface UserSubscriptionView {
  premium: boolean;
  status: SubscriptionStatus | null;
  product_id: string | null;
  current_period_end: string | null;
  auto_renew: boolean;
}

export interface InternalUserPremiumView {
  user_id: string;
  premium: boolean;
  premium_until: string | null;
}

export interface AdminUserSubscriptionsView {
  user_id: string;
  premium: boolean;
  premium_until: string | null;
  subscriptions: SubscriptionDto[];
  receipts: Array<{
    id: string;
    subscription_id: string | null;
    store: SubscriptionStore;
    product_id: string | null;
    original_txn_id: string | null;
    raw: unknown;
    created_at: string;
  }>;
}

@Injectable()
export class SubscriptionQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async getUserSubscription(userId: string, now = new Date()): Promise<UserSubscriptionView> {
    const subs = await this.prisma.subscription.findMany({
      where: { user_id: userId },
      orderBy: [{ current_period_end: 'desc' }, { updated_at: 'desc' }],
    });

    if (subs.length === 0) {
      return {
        premium: false,
        status: null,
        product_id: null,
        current_period_end: null,
        auto_renew: false,
      };
    }

    const premiumState = recomputePremium(
      subs.map((s) => ({
        status: s.status as SubscriptionStatus,
        current_period_end: s.current_period_end,
      })),
      now,
    );

    const qualifying = subs.find((s) =>
      isQualifyingSubscription(
        { status: s.status as SubscriptionStatus, current_period_end: s.current_period_end },
        now,
      ),
    );
    const chosen = qualifying ?? subs[0];

    return {
      premium: premiumState.premium,
      status: chosen.status as SubscriptionStatus,
      product_id: chosen.product_id,
      current_period_end: chosen.current_period_end.toISOString(),
      auto_renew: chosen.auto_renew,
    };
  }

  async getInternalUserPremium(userId: string): Promise<InternalUserPremiumView> {
    const row = await this.prisma.userPremium.findUnique({
      where: { user_id: userId },
    });

    return {
      user_id: userId,
      premium: row?.premium ?? false,
      premium_until: row?.premium_until ? row.premium_until.toISOString() : null,
    };
  }

  async getAdminUserSubscriptions(userId: string): Promise<AdminUserSubscriptionsView> {
    const [premiumRow, subs, receipts] = await Promise.all([
      this.prisma.userPremium.findUnique({ where: { user_id: userId } }),
      this.prisma.subscription.findMany({
        where: { user_id: userId },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.receipt.findMany({
        where: { user_id: userId },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: 50,
      }),
    ]);

    return {
      user_id: userId,
      premium: premiumRow?.premium ?? false,
      premium_until: premiumRow?.premium_until ? premiumRow.premium_until.toISOString() : null,
      subscriptions: subs.map(toSubscriptionDto),
      receipts: receipts.map((r) => ({
        id: r.id,
        subscription_id: r.subscription_id,
        store: r.store as SubscriptionStore,
        product_id: r.product_id,
        original_txn_id: r.original_txn_id,
        raw: r.raw,
        created_at: r.created_at.toISOString(),
      })),
    };
  }
}
