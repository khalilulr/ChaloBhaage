import { KNOWN_BADGE_RULE_TYPES } from './config-snapshot.types';
import { validateConfigSnapshot } from './config-validator';
import { generateDefaultSnapshot } from './default-snapshot';

describe('generateDefaultSnapshot', () => {
  it('produces a valid snapshot accepted by validateConfigSnapshot', () => {
    const snapshot = generateDefaultSnapshot();
    const result = validateConfigSnapshot(snapshot);
    expect(result).toEqual({ valid: true, errors: [] });
  });

  it('contains 14 levels from 1 km to 10 km with last 2 premium-only and ceiling 10', () => {
    const snapshot = generateDefaultSnapshot();

    expect(snapshot.levels).toHaveLength(14);
    expect(snapshot.levels[0].number).toBe(1);
    expect(snapshot.levels[0].target.distance_m).toBe(1000);
    expect(snapshot.levels[13].number).toBe(14);
    expect(snapshot.levels[13].target.distance_m).toBe(10000);

    for (let i = 1; i < snapshot.levels.length; i++) {
      expect(snapshot.levels[i].target.distance_m).toBeGreaterThan(
        snapshot.levels[i - 1].target.distance_m,
      );
    }

    expect(snapshot.settings.coin_skip_ceiling).toBe(10);
    expect(snapshot.settings.premium_only_last_levels).toBe(2);
    expect(snapshot.levels.filter((l) => l.premium_only).map((l) => l.number)).toEqual([13, 14]);
    expect(
      snapshot.levels
        .filter((l) => l.skippable && l.number <= 10)
        .every((l) => (l.skip_cost ?? 0) > 0),
    ).toBe(true);
  });

  it('contains 6 tiers from newbie to grandmaster with top two requiring 12 and 14 levels cleared', () => {
    const snapshot = generateDefaultSnapshot();

    expect(snapshot.rank_tiers).toHaveLength(6);
    expect(snapshot.rank_tiers.map((t) => t.key)).toEqual([
      'newbie',
      'pupil',
      'specialist',
      'expert',
      'master',
      'grandmaster',
    ]);
    expect(snapshot.rank_tiers[4].min_levels_cleared).toBe(12);
    expect(snapshot.rank_tiers[5].min_levels_cleared).toBe(14);
  });

  it('contains badges with known rule types and required shop items', () => {
    const snapshot = generateDefaultSnapshot();

    expect(snapshot.badges.length).toBeGreaterThanOrEqual(3);
    for (const badge of snapshot.badges) {
      expect(KNOWN_BADGE_RULE_TYPES).toContain(badge.rule.type);
    }

    expect(snapshot.shop_items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'theme_dusk', price: 150 }),
        expect.objectContaining({ id: 'route_amber', price: 60 }),
        expect.objectContaining({ id: 'streak_freeze', price: 100 }),
      ]),
    );
  });

  it('returns fresh isolated objects on repeated calls', () => {
    const a = generateDefaultSnapshot();
    const b = generateDefaultSnapshot();
    a.levels[0].coin_reward = 9999;
    a.shop_items[0].price = 9999;
    expect(b.levels[0].coin_reward).not.toBe(9999);
    expect(b.shop_items[0].price).not.toBe(9999);
  });
});
