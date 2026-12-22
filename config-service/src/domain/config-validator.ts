import {
  CONFIG_SECTIONS,
  ConfigSection,
  KNOWN_BADGE_RULE_TYPES,
  ValidationErrorDetail,
  ValidationResult,
} from './config-snapshot.types';

const BADGE_RULE_TYPE_SET: ReadonlySet<string> = new Set(KNOWN_BADGE_RULE_TYPES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function pushError(
  errors: ValidationErrorDetail[],
  field: string,
  rule: string,
  message: string,
): void {
  errors.push({ field, rule, message });
}

interface ParsedLevelSummary {
  count: number;
  items: Array<{
    index: number;
    number: number | null;
    skippable: boolean | null;
    premium_only: boolean | null;
    skip_cost: unknown;
  }>;
}

function validateLevels(raw: unknown, errors: ValidationErrorDetail[]): ParsedLevelSummary | null {
  if (!Array.isArray(raw)) {
    pushError(errors, 'levels', 'type', 'levels must be an array.');
    return null;
  }
  if (raw.length === 0) {
    pushError(errors, 'levels', 'non_empty', 'levels must contain at least one level.');
    return null;
  }

  const count = raw.length;
  const seenNumbers = new Set<number>();
  const items: ParsedLevelSummary['items'] = [];

  for (let i = 0; i < count; i++) {
    const level = raw[i];
    const prefix = `levels[${i}]`;
    if (!isPlainObject(level)) {
      pushError(errors, prefix, 'type', `${prefix} must be an object.`);
      items.push({ index: i, number: null, skippable: null, premium_only: null, skip_cost: null });
      continue;
    }

    let validNumber: number | null = null;
    if (typeof level.number !== 'number' || !Number.isInteger(level.number) || level.number < 1) {
      pushError(
        errors,
        `${prefix}.number`,
        'level_number',
        `${prefix}.number must be an integer >= 1.`,
      );
    } else if (seenNumbers.has(level.number)) {
      pushError(
        errors,
        `${prefix}.number`,
        'duplicate_level_number',
        `Duplicate level number ${level.number}.`,
      );
    } else {
      seenNumbers.add(level.number);
      validNumber = level.number;
    }

    if (!isPlainObject(level.target)) {
      pushError(errors, `${prefix}.target`, 'type', `${prefix}.target must be an object.`);
    } else {
      if (!isPositiveFiniteNumber(level.target.distance_m)) {
        pushError(
          errors,
          `${prefix}.target.distance_m`,
          'positive_target',
          `${prefix}.target.distance_m must be a positive number.`,
        );
      }
      if (!isPositiveFiniteNumber(level.target.max_time_s)) {
        pushError(
          errors,
          `${prefix}.target.max_time_s`,
          'positive_target',
          `${prefix}.target.max_time_s must be a positive number.`,
        );
      }
    }

    if (!isNonNegativeFiniteNumber(level.coin_reward)) {
      pushError(
        errors,
        `${prefix}.coin_reward`,
        'non_negative_number',
        `${prefix}.coin_reward must be a finite number >= 0.`,
      );
    }

    const skippable = typeof level.skippable === 'boolean' ? level.skippable : null;
    if (skippable === null) {
      pushError(errors, `${prefix}.skippable`, 'type', `${prefix}.skippable must be a boolean.`);
    }

    const premiumOnly = typeof level.premium_only === 'boolean' ? level.premium_only : null;
    if (premiumOnly === null) {
      pushError(
        errors,
        `${prefix}.premium_only`,
        'type',
        `${prefix}.premium_only must be a boolean.`,
      );
    }

    if (level.skip_cost !== undefined && level.skip_cost !== null) {
      if (!isPositiveFiniteNumber(level.skip_cost)) {
        pushError(
          errors,
          `${prefix}.skip_cost`,
          'positive_skip_cost',
          `${prefix}.skip_cost must be a positive number when provided.`,
        );
      }
    }

    items.push({
      index: i,
      number: validNumber,
      skippable,
      premium_only: premiumOnly,
      skip_cost: level.skip_cost,
    });
  }

  for (let expected = 1; expected <= count; expected++) {
    if (!seenNumbers.has(expected)) {
      pushError(
        errors,
        'levels',
        'level_sequence',
        `Level numbers must be exactly 1..${count} (missing ${expected}).`,
      );
      break;
    }
  }
  for (const num of seenNumbers) {
    if (num > count) {
      pushError(
        errors,
        'levels',
        'level_sequence',
        `Level number ${num} exceeds total level count ${count}; level numbers must be 1..${count}.`,
      );
    }
  }

  return { count, items };
}

interface ParsedSettingsSummary {
  coin_skip_ceiling: number | null;
  premium_only_last_levels: number | null;
  walk_tier_cap: string | null;
}

function validateRatingSettings(raw: unknown, errors: ValidationErrorDetail[]): void {
  if (!isPlainObject(raw)) {
    pushError(errors, 'settings.rating', 'type', 'settings.rating must be an object.');
    return;
  }

  if (!Array.isArray(raw.reference_pace_bands) || raw.reference_pace_bands.length === 0) {
    pushError(
      errors,
      'settings.rating.reference_pace_bands',
      'non_empty',
      'settings.rating.reference_pace_bands must be a non-empty array.',
    );
  } else {
    let prevUpToM: number | null = null;
    for (let i = 0; i < raw.reference_pace_bands.length; i++) {
      const band = raw.reference_pace_bands[i];
      const prefix = `settings.rating.reference_pace_bands[${i}]`;
      if (!isPlainObject(band)) {
        pushError(errors, prefix, 'type', `${prefix} must be an object.`);
        continue;
      }
      if (!isPositiveFiniteNumber(band.up_to_m)) {
        pushError(errors, `${prefix}.up_to_m`, 'positive_number', 'up_to_m must be > 0.');
      } else {
        if (prevUpToM !== null && band.up_to_m <= prevUpToM) {
          pushError(
            errors,
            `${prefix}.up_to_m`,
            'ascending_pace_band',
            'reference_pace_bands up_to_m values must be strictly ascending.',
          );
        }
        prevUpToM = band.up_to_m;
      }
      if (!isPositiveFiniteNumber(band.pace_s_per_km)) {
        pushError(
          errors,
          `${prefix}.pace_s_per_km`,
          'positive_number',
          'pace_s_per_km must be > 0.',
        );
      }
    }
  }

  if (!isPositiveFiniteNumber(raw.k)) {
    pushError(errors, 'settings.rating.k', 'positive_number', 'settings.rating.k must be > 0.');
  }
  if (
    typeof raw.alpha !== 'number' ||
    !Number.isFinite(raw.alpha) ||
    raw.alpha <= 0 ||
    raw.alpha > 1
  ) {
    pushError(
      errors,
      'settings.rating.alpha',
      'alpha_range',
      'settings.rating.alpha must be in (0, 1].',
    );
  }
  if (!isPositiveFiniteNumber(raw.max_gain)) {
    pushError(
      errors,
      'settings.rating.max_gain',
      'positive_number',
      'settings.rating.max_gain must be > 0.',
    );
  }
  if (!isPositiveFiniteNumber(raw.max_drop)) {
    pushError(
      errors,
      'settings.rating.max_drop',
      'positive_number',
      'settings.rating.max_drop must be > 0.',
    );
  }
  if (!isPositiveFiniteNumber(raw.race_k)) {
    pushError(
      errors,
      'settings.rating.race_k',
      'positive_number',
      'settings.rating.race_k must be > 0.',
    );
  }
  if (!isNonNegativeFiniteNumber(raw.start_rating)) {
    pushError(
      errors,
      'settings.rating.start_rating',
      'non_negative_number',
      'settings.rating.start_rating must be >= 0.',
    );
  }
}

function validateSettings(
  raw: unknown,
  errors: ValidationErrorDetail[],
): ParsedSettingsSummary | null {
  if (!isPlainObject(raw)) {
    pushError(errors, 'settings', 'type', 'settings must be an object.');
    return null;
  }

  const coinSkipCeiling = isNonNegativeInteger(raw.coin_skip_ceiling)
    ? raw.coin_skip_ceiling
    : null;
  if (coinSkipCeiling === null) {
    pushError(
      errors,
      'settings.coin_skip_ceiling',
      'non_negative_integer',
      'settings.coin_skip_ceiling must be an integer >= 0.',
    );
  }

  const premiumOnlyLast = isNonNegativeInteger(raw.premium_only_last_levels)
    ? raw.premium_only_last_levels
    : null;
  if (premiumOnlyLast === null) {
    pushError(
      errors,
      'settings.premium_only_last_levels',
      'non_negative_integer',
      'settings.premium_only_last_levels must be an integer >= 0.',
    );
  }

  if (
    typeof raw.max_levels_per_skip !== 'number' ||
    !Number.isInteger(raw.max_levels_per_skip) ||
    raw.max_levels_per_skip < 1
  ) {
    pushError(
      errors,
      'settings.max_levels_per_skip',
      'max_levels_per_skip',
      'settings.max_levels_per_skip must be an integer >= 1.',
    );
  }

  if (
    typeof raw.suspicious_limit !== 'number' ||
    !Number.isInteger(raw.suspicious_limit) ||
    raw.suspicious_limit < 1
  ) {
    pushError(
      errors,
      'settings.suspicious_limit',
      'positive_integer',
      'settings.suspicious_limit must be an integer >= 1.',
    );
  }

  if (
    typeof raw.suspicious_block_days !== 'number' ||
    !Number.isInteger(raw.suspicious_block_days) ||
    raw.suspicious_block_days < 1
  ) {
    pushError(
      errors,
      'settings.suspicious_block_days',
      'positive_integer',
      'settings.suspicious_block_days must be an integer >= 1.',
    );
  }

  if (
    typeof raw.guest_expiry_days !== 'number' ||
    !Number.isInteger(raw.guest_expiry_days) ||
    raw.guest_expiry_days < 1
  ) {
    pushError(
      errors,
      'settings.guest_expiry_days',
      'positive_integer',
      'settings.guest_expiry_days must be an integer >= 1.',
    );
  }

  if (!isNonNegativeFiniteNumber(raw.tie_window_m)) {
    pushError(
      errors,
      'settings.tie_window_m',
      'non_negative_number',
      'settings.tie_window_m must be a finite number >= 0.',
    );
  }

  if (!isNonNegativeFiniteNumber(raw.disconnect_hold_s)) {
    pushError(
      errors,
      'settings.disconnect_hold_s',
      'non_negative_number',
      'settings.disconnect_hold_s must be a finite number >= 0.',
    );
  }

  const walkTierCap = isNonEmptyString(raw.walk_tier_cap) ? raw.walk_tier_cap : null;
  if (walkTierCap === null) {
    pushError(
      errors,
      'settings.walk_tier_cap',
      'non_empty_string',
      'settings.walk_tier_cap must be a non-empty string.',
    );
  }

  validateRatingSettings(raw.rating, errors);

  return {
    coin_skip_ceiling: coinSkipCeiling,
    premium_only_last_levels: premiumOnlyLast,
    walk_tier_cap: walkTierCap,
  };
}

function validateRankTiers(raw: unknown, errors: ValidationErrorDetail[]): Set<string> | null {
  if (!Array.isArray(raw)) {
    pushError(errors, 'rank_tiers', 'type', 'rank_tiers must be an array.');
    return null;
  }
  if (raw.length === 0) {
    pushError(errors, 'rank_tiers', 'non_empty', 'rank_tiers must contain at least one tier.');
    return null;
  }

  const seenKeys = new Set<string>();
  let prevMinRating: number | null = null;

  for (let i = 0; i < raw.length; i++) {
    const tier = raw[i];
    const prefix = `rank_tiers[${i}]`;
    if (!isPlainObject(tier)) {
      pushError(errors, prefix, 'type', `${prefix} must be an object.`);
      continue;
    }

    if (!isNonEmptyString(tier.key)) {
      pushError(errors, `${prefix}.key`, 'non_empty_string', `${prefix}.key must be non-empty.`);
    } else if (seenKeys.has(tier.key)) {
      pushError(
        errors,
        `${prefix}.key`,
        'duplicate_tier_key',
        `Duplicate rank tier key "${tier.key}".`,
      );
    } else {
      seenKeys.add(tier.key);
    }

    if (!isNonNegativeFiniteNumber(tier.min_rating)) {
      pushError(
        errors,
        `${prefix}.min_rating`,
        'non_negative_number',
        `${prefix}.min_rating must be a finite number >= 0.`,
      );
    } else {
      if (prevMinRating !== null && tier.min_rating <= prevMinRating) {
        pushError(
          errors,
          `${prefix}.min_rating`,
          'ascending_min_rating',
          `rank_tiers min_rating must be strictly ascending (${tier.min_rating} <= ${prevMinRating}).`,
        );
      }
      prevMinRating = tier.min_rating;
    }

    if (!isNonNegativeInteger(tier.min_levels_cleared)) {
      pushError(
        errors,
        `${prefix}.min_levels_cleared`,
        'non_negative_integer',
        `${prefix}.min_levels_cleared must be an integer >= 0.`,
      );
    }
  }

  return seenKeys;
}

function validateBadges(raw: unknown, errors: ValidationErrorDetail[]): void {
  if (!Array.isArray(raw)) {
    pushError(errors, 'badges', 'type', 'badges must be an array.');
    return;
  }

  const seenIds = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const badge = raw[i];
    const prefix = `badges[${i}]`;
    if (!isPlainObject(badge)) {
      pushError(errors, prefix, 'type', `${prefix} must be an object.`);
      continue;
    }

    if (!isNonEmptyString(badge.id)) {
      pushError(errors, `${prefix}.id`, 'non_empty_string', `${prefix}.id must be non-empty.`);
    } else if (seenIds.has(badge.id)) {
      pushError(errors, `${prefix}.id`, 'duplicate_badge_id', `Duplicate badge id "${badge.id}".`);
    } else {
      seenIds.add(badge.id);
    }

    if (!isNonEmptyString(badge.name)) {
      pushError(errors, `${prefix}.name`, 'non_empty_string', `${prefix}.name must be non-empty.`);
    }

    if (!isPlainObject(badge.rule)) {
      pushError(errors, `${prefix}.rule`, 'type', `${prefix}.rule must be an object.`);
    } else {
      if (typeof badge.rule.type !== 'string' || !BADGE_RULE_TYPE_SET.has(badge.rule.type)) {
        pushError(
          errors,
          `${prefix}.rule.type`,
          'unknown_badge_rule_type',
          `Unknown badge rule type "${String(badge.rule.type)}".`,
        );
      }
      if (!isPositiveFiniteNumber(badge.rule.value)) {
        pushError(
          errors,
          `${prefix}.rule.value`,
          'positive_number',
          `${prefix}.rule.value must be a positive number.`,
        );
      }
    }
  }
}

function validateShopItems(raw: unknown, errors: ValidationErrorDetail[]): void {
  if (!Array.isArray(raw)) {
    pushError(errors, 'shop_items', 'type', 'shop_items must be an array.');
    return;
  }

  const seenIds = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const prefix = `shop_items[${i}]`;
    if (!isPlainObject(item)) {
      pushError(errors, prefix, 'type', `${prefix} must be an object.`);
      continue;
    }

    if (!isNonEmptyString(item.id)) {
      pushError(errors, `${prefix}.id`, 'non_empty_string', `${prefix}.id must be non-empty.`);
    } else if (seenIds.has(item.id)) {
      pushError(
        errors,
        `${prefix}.id`,
        'duplicate_shop_item_id',
        `Duplicate shop item id "${item.id}".`,
      );
    } else {
      seenIds.add(item.id);
    }

    if (!isNonEmptyString(item.type)) {
      pushError(errors, `${prefix}.type`, 'non_empty_string', `${prefix}.type must be non-empty.`);
    }

    if (!isNonEmptyString(item.name)) {
      pushError(errors, `${prefix}.name`, 'non_empty_string', `${prefix}.name must be non-empty.`);
    }

    if (!isPositiveFiniteNumber(item.price)) {
      pushError(
        errors,
        `${prefix}.price`,
        'positive_price',
        `${prefix}.price must be a positive number.`,
      );
    }
  }
}

function validateAreaScopes(raw: unknown, errors: ValidationErrorDetail[]): void {
  if (raw === undefined) {
    return;
  }
  if (!Array.isArray(raw)) {
    pushError(errors, 'area_scopes', 'type', 'area_scopes must be an array.');
    return;
  }

  const seenScopes = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const prefix = `area_scopes[${i}]`;
    if (!isPlainObject(item)) {
      pushError(errors, prefix, 'type', `${prefix} must be an object.`);
      continue;
    }

    if (!isNonEmptyString(item.scope)) {
      pushError(
        errors,
        `${prefix}.scope`,
        'non_empty_string',
        `${prefix}.scope must be non-empty.`,
      );
    } else if (seenScopes.has(item.scope)) {
      pushError(
        errors,
        `${prefix}.scope`,
        'duplicate_scope',
        `Duplicate area scope "${item.scope}".`,
      );
    } else {
      seenScopes.add(item.scope);
    }

    if (!isNonEmptyString(item.label)) {
      pushError(
        errors,
        `${prefix}.label`,
        'non_empty_string',
        `${prefix}.label must be non-empty.`,
      );
    }

    if (!isNonNegativeInteger(item.order)) {
      pushError(
        errors,
        `${prefix}.order`,
        'non_negative_integer',
        `${prefix}.order must be an integer >= 0.`,
      );
    }

    if (typeof item.enabled !== 'boolean') {
      pushError(errors, `${prefix}.enabled`, 'boolean', `${prefix}.enabled must be a boolean.`);
    }
  }
}

function validateCrossSectionRules(
  levels: ParsedLevelSummary | null,
  settings: ParsedSettingsSummary | null,
  tierKeys: Set<string> | null,
  errors: ValidationErrorDetail[],
): void {
  if (levels && settings) {
    const n = levels.count;
    const premiumCount = settings.premium_only_last_levels;
    const ceiling = settings.coin_skip_ceiling;

    if (premiumCount !== null) {
      if (premiumCount > n) {
        pushError(
          errors,
          'settings.premium_only_last_levels',
          'premium_count_exceeds_levels',
          `settings.premium_only_last_levels (${premiumCount}) cannot exceed total level count (${n}).`,
        );
      } else {
        const firstPremiumNumber = n - premiumCount + 1;
        for (const lvl of levels.items) {
          if (lvl.number === null || lvl.premium_only === null) {
            continue;
          }
          const expected = lvl.number >= firstPremiumNumber;
          if (lvl.premium_only !== expected) {
            pushError(
              errors,
              `levels[${lvl.index}].premium_only`,
              'premium_only_mismatch',
              `Level ${lvl.number} must have premium_only=${expected} (last ${premiumCount} of ${n} levels are premium_only).`,
            );
          }
        }
      }

      if (ceiling !== null && ceiling > n - premiumCount) {
        pushError(
          errors,
          'settings.coin_skip_ceiling',
          'coin_skip_ceiling',
          `settings.coin_skip_ceiling (${ceiling}) must be <= ${n - premiumCount} (total levels ${n} minus premium_only_last_levels ${premiumCount}).`,
        );
      }
    }

    if (ceiling !== null) {
      for (const lvl of levels.items) {
        if (lvl.number === null || lvl.skippable !== true) {
          continue;
        }
        if (lvl.number <= ceiling && (lvl.skip_cost === undefined || lvl.skip_cost === null)) {
          pushError(
            errors,
            `levels[${lvl.index}].skip_cost`,
            'skip_cost_required',
            `Level ${lvl.number} is skippable and <= coin_skip_ceiling (${ceiling}), so skip_cost is required.`,
          );
        }
      }
    }
  }

  if (settings?.walk_tier_cap && tierKeys && !tierKeys.has(settings.walk_tier_cap)) {
    pushError(
      errors,
      'settings.walk_tier_cap',
      'walk_tier_cap',
      `settings.walk_tier_cap "${settings.walk_tier_cap}" must match a key in rank_tiers.`,
    );
  }
}

/**
 * Purely validates a complete config snapshot and collects all rule violations.
 */
export function validateConfigSnapshot(snapshot: unknown): ValidationResult {
  const errors: ValidationErrorDetail[] = [];

  if (!isPlainObject(snapshot)) {
    pushError(errors, 'snapshot', 'type', 'Config snapshot must be a JSON object.');
    return { valid: false, errors };
  }

  const levels = validateLevels(snapshot.levels, errors);
  const settings = validateSettings(snapshot.settings, errors);
  const tierKeys = validateRankTiers(snapshot.rank_tiers, errors);
  validateBadges(snapshot.badges, errors);
  validateShopItems(snapshot.shop_items, errors);
  validateAreaScopes(snapshot.area_scopes, errors);
  validateCrossSectionRules(levels, settings, tierKeys, errors);

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Purely validates a single draft section body without cross-section constraints.
 */
export function validateConfigSection(section: ConfigSection, body: unknown): ValidationResult {
  const errors: ValidationErrorDetail[] = [];

  if (!CONFIG_SECTIONS.includes(section)) {
    pushError(errors, 'section', 'invalid_section', `Unknown config section "${String(section)}".`);
    return { valid: false, errors };
  }

  switch (section) {
    case 'levels':
      validateLevels(body, errors);
      break;
    case 'settings':
      validateSettings(body, errors);
      break;
    case 'rank_tiers':
      validateRankTiers(body, errors);
      break;
    case 'badges':
      validateBadges(body, errors);
      break;
    case 'shop_items':
      validateShopItems(body, errors);
      break;
    case 'area_scopes':
      validateAreaScopes(body, errors);
      break;
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
