import { CONFIG_SECTIONS, ConfigSnapshot, KNOWN_BADGE_RULE_TYPES } from './config-snapshot.types';
import { validateConfigSection, validateConfigSnapshot } from './config-validator';
import { generateDefaultSnapshot } from './default-snapshot';

describe('validateConfigSnapshot', () => {
  function cloneDefault(): ConfigSnapshot {
    return generateDefaultSnapshot();
  }

  it('accepts a valid snapshot', () => {
    const result = validateConfigSnapshot(cloneDefault());
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('rejects non-object inputs', () => {
    expect(validateConfigSnapshot(null).valid).toBe(false);
    expect(validateConfigSnapshot([]).valid).toBe(false);
    expect(validateConfigSnapshot('invalid').valid).toBe(false);
  });

  describe('level rules', () => {
    it('rejects empty levels array', () => {
      const snapshot = cloneDefault();
      snapshot.levels = [];
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.field === 'levels')).toBe(true);
    });

    it('rejects gaps in level numbers 1..N', () => {
      const snapshot = cloneDefault();
      snapshot.levels[5].number = 99;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'level_sequence')).toBe(true);
    });

    it('rejects duplicate level numbers', () => {
      const snapshot = cloneDefault();
      snapshot.levels[1].number = 1;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'duplicate_level_number')).toBe(true);
    });

    it('rejects non-positive level targets', () => {
      const snapshot = cloneDefault();
      snapshot.levels[0].target.distance_m = 0;
      snapshot.levels[1].target.max_time_s = -5;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.filter((e) => e.rule === 'positive_target')).toHaveLength(2);
    });

    it('requires premium_only true exactly for the last premium_only_last_levels levels', () => {
      const snapshot = cloneDefault();
      snapshot.levels[0].premium_only = true;
      snapshot.levels[12].premium_only = false;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.filter((e) => e.rule === 'premium_only_mismatch')).toHaveLength(2);
    });

    it('allows premium_only_last_levels = 0 when all levels are non-premium', () => {
      const snapshot = cloneDefault();
      snapshot.settings.premium_only_last_levels = 0;
      for (const lvl of snapshot.levels) {
        lvl.premium_only = false;
      }
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(true);
    });

    it('rejects coin_skip_ceiling greater than N minus premium_only_last_levels', () => {
      const snapshot = cloneDefault();
      snapshot.settings.coin_skip_ceiling = 13; // 14 - 2 = 12 max
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'coin_skip_ceiling')).toBe(true);
    });

    it('accepts coin_skip_ceiling equal to N minus premium_only_last_levels when skip_costs are set', () => {
      const snapshot = cloneDefault();
      snapshot.settings.coin_skip_ceiling = 12;
      snapshot.levels[10].skippable = true;
      snapshot.levels[10].skip_cost = 400;
      snapshot.levels[11].skippable = true;
      snapshot.levels[11].skip_cost = 450;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(true);
    });

    it('rejects max_levels_per_skip < 1', () => {
      const snapshot = cloneDefault();
      snapshot.settings.max_levels_per_skip = 0;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'max_levels_per_skip')).toBe(true);
    });

    it('requires skip_cost for skippable levels at or below coin_skip_ceiling', () => {
      const snapshot = cloneDefault();
      snapshot.levels[3].skippable = true;
      snapshot.levels[3].skip_cost = null;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'skip_cost_required')).toBe(true);
    });

    it('allows null skip_cost for non-skippable levels or levels above ceiling', () => {
      const snapshot = cloneDefault();
      snapshot.levels[0].skippable = false;
      snapshot.levels[0].skip_cost = null;
      snapshot.levels[10].skippable = true; // above ceiling 10
      snapshot.levels[10].skip_cost = null;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(true);
    });

    it('rejects non-positive skip_cost when provided', () => {
      const snapshot = cloneDefault();
      snapshot.levels[0].skip_cost = 0;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'positive_skip_cost')).toBe(true);
    });
  });

  describe('rank_tiers and walk_tier_cap rules', () => {
    it('rejects duplicate tier keys', () => {
      const snapshot = cloneDefault();
      snapshot.rank_tiers[1].key = 'newbie';
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'duplicate_tier_key')).toBe(true);
    });

    it('rejects non-ascending min_rating', () => {
      const snapshot = cloneDefault();
      snapshot.rank_tiers[2].min_rating = snapshot.rank_tiers[1].min_rating;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'ascending_min_rating')).toBe(true);
    });

    it('rejects walk_tier_cap that is not a rank_tiers key', () => {
      const snapshot = cloneDefault();
      snapshot.settings.walk_tier_cap = 'legend';
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'walk_tier_cap')).toBe(true);
    });
  });

  describe('shop_items rules', () => {
    it('rejects duplicate shop item ids', () => {
      const snapshot = cloneDefault();
      snapshot.shop_items.push({
        id: 'theme_dusk',
        type: 'card_theme',
        name: 'Duplicate',
        price: 50,
      });
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'duplicate_shop_item_id')).toBe(true);
    });

    it('rejects zero or negative shop item prices', () => {
      const snapshot = cloneDefault();
      snapshot.shop_items[0].price = 0;
      snapshot.shop_items[1].price = -10;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.filter((e) => e.rule === 'positive_price')).toHaveLength(2);
    });
  });

  describe('badge rules', () => {
    it('accepts all known badge rule types', () => {
      const snapshot = cloneDefault();
      snapshot.badges = KNOWN_BADGE_RULE_TYPES.map((type, idx) => ({
        id: `badge_${idx}`,
        name: `Badge ${idx}`,
        rule: { type, value: idx + 1 },
      }));
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(true);
    });

    it('rejects duplicate badge ids', () => {
      const snapshot = cloneDefault();
      snapshot.badges.push({
        id: snapshot.badges[0].id,
        name: 'Duplicate Badge',
        rule: { type: 'runs_count_gte', value: 5 },
      });
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'duplicate_badge_id')).toBe(true);
    });

    it('rejects unknown badge rule types', () => {
      const snapshot = cloneDefault();
      (snapshot.badges[0].rule as { type: string; value: number }).type = 'magic_power_gte';
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'unknown_badge_rule_type')).toBe(true);
    });
  });

  describe('rating settings rules', () => {
    it('rejects descending pace bands and out-of-range alpha', () => {
      const snapshot = cloneDefault();
      snapshot.settings.rating.reference_pace_bands[1].up_to_m = 1000;
      snapshot.settings.rating.alpha = 1.5;
      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.rule === 'ascending_pace_band')).toBe(true);
      expect(res.errors.some((e) => e.rule === 'alpha_range')).toBe(true);
    });
  });

  it('collects multiple errors across sections in a single pass', () => {
    const snapshot = cloneDefault();
    snapshot.levels[0].target.distance_m = -1;
    snapshot.settings.max_levels_per_skip = 0;
    snapshot.settings.walk_tier_cap = 'nonexistent';
    snapshot.shop_items[0].price = -5;
    (snapshot.badges[0].rule as { type: string; value: number }).type = 'unknown_rule';

    const res = validateConfigSnapshot(snapshot);
    expect(res.valid).toBe(false);
    expect(res.errors.length).toBeGreaterThanOrEqual(5);
  });

  describe('structural and type edge cases across sections', () => {
    it('rejects invalid types for top-level sections and elements', () => {
      const broken = {
        levels: 'not-an-array',
        settings: 'not-an-object',
        rank_tiers: 'not-an-array',
        badges: 'not-an-array',
        shop_items: 'not-an-array',
      };
      const res = validateConfigSnapshot(broken);
      expect(res.valid).toBe(false);
      expect(res.errors.map((e) => e.field)).toEqual(
        expect.arrayContaining(['levels', 'settings', 'rank_tiers', 'badges', 'shop_items']),
      );
    });

    it('rejects malformed level entries, targets, rewards, flags, and premium_count > N', () => {
      const snapshot = cloneDefault() as unknown as Record<string, unknown>;
      const levels = snapshot.levels as unknown[];
      levels[0] = 'bad-level';
      levels[1] = {
        number: 0,
        target: 'bad-target',
        coin_reward: -10,
        skip_cost: null,
        skippable: 'yes',
        premium_only: 'no',
      };
      (snapshot.settings as Record<string, unknown>).premium_only_last_levels = 99;

      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.map((e) => e.rule)).toEqual(
        expect.arrayContaining([
          'type',
          'level_number',
          'non_negative_number',
          'premium_count_exceeds_levels',
        ]),
      );
    });

    it('rejects invalid numeric and string fields inside settings and rating', () => {
      const snapshot = cloneDefault() as unknown as Record<string, unknown>;
      const settings = snapshot.settings as Record<string, unknown>;
      settings.coin_skip_ceiling = -1;
      settings.premium_only_last_levels = -1;
      settings.suspicious_limit = 0;
      settings.suspicious_block_days = 0;
      settings.guest_expiry_days = 0;
      settings.tie_window_m = -1;
      settings.disconnect_hold_s = -5;
      settings.walk_tier_cap = '   ';
      settings.rating = {
        reference_pace_bands: ['bad-band', { up_to_m: 0, pace_s_per_km: -10 }],
        k: 0,
        alpha: 0,
        max_gain: -1,
        max_drop: 0,
        race_k: 0,
        start_rating: -100,
      };

      const res = validateConfigSnapshot(snapshot);
      expect(res.valid).toBe(false);
      expect(res.errors.length).toBeGreaterThanOrEqual(14);
    });

    it('rejects empty/non-object rating and empty reference_pace_bands', () => {
      const snapshot = cloneDefault() as unknown as Record<string, unknown>;
      (snapshot.settings as Record<string, unknown>).rating = null;
      expect(validateConfigSnapshot(snapshot).valid).toBe(false);

      const snapshot2 = cloneDefault() as unknown as Record<string, unknown>;
      (
        (snapshot2.settings as Record<string, unknown>).rating as Record<string, unknown>
      ).reference_pace_bands = [];
      expect(validateConfigSnapshot(snapshot2).valid).toBe(false);
    });

    it('rejects malformed rank_tiers, badges, and shop_items entries', () => {
      const snapshot = cloneDefault() as unknown as Record<string, unknown>;
      snapshot.rank_tiers = [];
      expect(validateConfigSnapshot(snapshot).valid).toBe(false);

      const snapshot2 = cloneDefault() as unknown as Record<string, unknown>;
      snapshot2.rank_tiers = ['bad-tier', { key: '', min_rating: -1, min_levels_cleared: -2 }];
      snapshot2.badges = [
        'bad-badge',
        { id: '', name: '', rule: 'bad-rule' },
        { id: 'b1', name: 'Ok', rule: { type: 'runs_count_gte', value: 0 } },
      ];
      snapshot2.shop_items = ['bad-item', { id: '', type: '', name: '', price: 10 }];

      const res = validateConfigSnapshot(snapshot2);
      expect(res.valid).toBe(false);
      expect(res.errors.length).toBeGreaterThanOrEqual(10);
    });
  });

  describe('validateConfigSection', () => {
    it('validates each valid section independently and rejects invalid section name', () => {
      const snapshot = cloneDefault();
      for (const section of CONFIG_SECTIONS) {
        const res = validateConfigSection(section, snapshot[section]);
        expect(res).toEqual({ valid: true, errors: [] });
      }

      const badSection = validateConfigSection('unknown' as never, {});
      expect(badSection.valid).toBe(false);
      expect(badSection.errors[0].rule).toBe('invalid_section');
    });

    it('rejects invalid section payloads per section', () => {
      const snapshot = cloneDefault();
      snapshot.shop_items[0].price = -1;
      const res = validateConfigSection('shop_items', snapshot.shop_items);
      expect(res.valid).toBe(false);
      expect(res.errors[0].rule).toBe('positive_price');
    });
  });
});
