import {
  MS_PER_DAY,
  recomputePremium,
  shouldEmitPremiumChanged,
  SUBSCRIPTION_STATUSES,
  SubscriptionStatus,
} from './index';

describe('recomputePremium (pure domain)', () => {
  const now = new Date('2026-12-09T12:00:00.000Z');
  const futureShort = new Date(now.getTime() + 5 * MS_PER_DAY);
  const futureLong = new Date(now.getTime() + 30 * MS_PER_DAY);
  const exactNow = new Date(now.getTime());
  const past = new Date(now.getTime() - 2 * MS_PER_DAY);

  it('returns non-premium when user has no subscriptions', () => {
    expect(recomputePremium([], now)).toEqual({
      premium: false,
      premium_until: null,
    });
  });

  it.each<[SubscriptionStatus, boolean]>([
    ['active', true],
    ['grace', true],
    ['expired', false],
    ['cancelled', false],
    ['refunded', false],
  ])(
    'single subscription with status=%s and future period_end -> premium=%s',
    (status, expected) => {
      const res = recomputePremium([{ status, current_period_end: futureShort }], now);
      expect(res).toEqual({
        premium: expected,
        premium_until: expected ? futureShort : null,
      });
    },
  );

  it.each<SubscriptionStatus>(SUBSCRIPTION_STATUSES)(
    'single subscription with status=%s at exact now or in the past -> premium=false',
    (status) => {
      expect(recomputePremium([{ status, current_period_end: exactNow }], now)).toEqual({
        premium: false,
        premium_until: null,
      });
      expect(recomputePremium([{ status, current_period_end: past }], now)).toEqual({
        premium: false,
        premium_until: null,
      });
    },
  );

  describe('exhaustive 2-subscription status matrix', () => {
    const qualifying = new Set<SubscriptionStatus>(['active', 'grace']);
    const cases: Array<{
      s1: SubscriptionStatus;
      end1: Date;
      s2: SubscriptionStatus;
      end2: Date;
      expectedPremium: boolean;
      expectedUntil: Date | null;
    }> = [];

    for (const s1 of SUBSCRIPTION_STATUSES) {
      for (const s2 of SUBSCRIPTION_STATUSES) {
        // Both future: s1 at +5d, s2 at +30d
        const q1 = qualifying.has(s1);
        const q2 = qualifying.has(s2);
        cases.push({
          s1,
          end1: futureShort,
          s2,
          end2: futureLong,
          expectedPremium: q1 || q2,
          expectedUntil: q2 ? futureLong : q1 ? futureShort : null,
        });

        // s1 future (+30d), s2 past (-2d)
        cases.push({
          s1,
          end1: futureLong,
          s2,
          end2: past,
          expectedPremium: q1,
          expectedUntil: q1 ? futureLong : null,
        });
      }
    }

    it.each(cases)(
      '($s1 @ $end1.toISOString(), $s2 @ $end2.toISOString()) -> premium=$expectedPremium',
      ({ s1, end1, s2, end2, expectedPremium, expectedUntil }) => {
        const res = recomputePremium(
          [
            { status: s1, current_period_end: end1 },
            { status: s2, current_period_end: end2 },
          ],
          now,
        );
        expect(res.premium).toBe(expectedPremium);
        expect(res.premium_until?.getTime() ?? null).toBe(expectedUntil?.getTime() ?? null);
      },
    );
  });

  it('picks the latest qualifying current_period_end and ignores non-qualifying later dates', () => {
    const farFuture = new Date(now.getTime() + 90 * MS_PER_DAY);
    const res = recomputePremium(
      [
        { status: 'active', current_period_end: futureShort },
        { status: 'grace', current_period_end: futureLong },
        { status: 'cancelled', current_period_end: farFuture },
        { status: 'refunded', current_period_end: farFuture },
        { status: 'expired', current_period_end: farFuture },
      ],
      now,
    );
    expect(res).toEqual({
      premium: true,
      premium_until: futureLong,
    });
  });

  it('shouldEmitPremiumChanged emits only on boolean transition', () => {
    expect(shouldEmitPremiumChanged(null, false)).toBe(false);
    expect(shouldEmitPremiumChanged(null, true)).toBe(true);
    expect(shouldEmitPremiumChanged(false, false)).toBe(false);
    expect(shouldEmitPremiumChanged(false, true)).toBe(true);
    expect(shouldEmitPremiumChanged(true, true)).toBe(false);
    expect(shouldEmitPremiumChanged(true, false)).toBe(true);
  });
});
