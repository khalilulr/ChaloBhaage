export const SUBSCRIPTION_STORES = ['apple', 'google', 'admin'] as const;
export type SubscriptionStore = (typeof SUBSCRIPTION_STORES)[number];

export const PURCHASE_STORES = ['apple', 'google'] as const;
export type PurchaseStore = (typeof PURCHASE_STORES)[number];

export const SUBSCRIPTION_STATUSES = [
  'active',
  'grace',
  'expired',
  'cancelled',
  'refunded',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const PREMIUM_QUALIFYING_STATUSES: ReadonlySet<SubscriptionStatus> = new Set([
  'active',
  'grace',
]);

export const MS_PER_DAY = 86_400_000;

export interface SubscriptionSnapshot {
  status: SubscriptionStatus;
  current_period_end: Date;
}

export interface PremiumState {
  premium: boolean;
  premium_until: Date | null;
}
