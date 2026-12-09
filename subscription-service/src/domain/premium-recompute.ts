import { PREMIUM_QUALIFYING_STATUSES, PremiumState, SubscriptionSnapshot } from './types';

export function isQualifyingSubscription(sub: SubscriptionSnapshot, now: Date): boolean {
  return (
    PREMIUM_QUALIFYING_STATUSES.has(sub.status) && sub.current_period_end.getTime() > now.getTime()
  );
}

/**
 * Pure premium calculation:
 * A user is premium iff they have at least one subscription with status `active` or `grace`
 * whose `current_period_end` is strictly in the future relative to `now`.
 * `premium_until` is the latest `current_period_end` across all qualifying subscriptions, or null.
 */
export function recomputePremium(
  subscriptions: ReadonlyArray<SubscriptionSnapshot>,
  now: Date = new Date(),
): PremiumState {
  let maxEndMs: number | null = null;

  for (const sub of subscriptions) {
    if (!isQualifyingSubscription(sub, now)) {
      continue;
    }
    const endMs = sub.current_period_end.getTime();
    if (maxEndMs === null || endMs > maxEndMs) {
      maxEndMs = endMs;
    }
  }

  if (maxEndMs === null) {
    return { premium: false, premium_until: null };
  }

  return {
    premium: true,
    premium_until: new Date(maxEndMs),
  };
}

/**
 * Determines whether a `premium.changed` domain event should be emitted.
 * Missing `user_premium` row (`previousPremium === null`) is treated as `false`.
 */
export function shouldEmitPremiumChanged(
  previousPremium: boolean | null,
  nextPremium: boolean,
): boolean {
  return (previousPremium ?? false) !== nextPremium;
}
