export type LedgerEntryType =
  | 'run_reward'
  | 'level_reward'
  | 'purchase'
  | 'skip_cost'
  | 'admin_adjustment'
  | 'refund'
  | 'reversal'
  | 'other';

export type LedgerEntryStatus = 'held' | 'released' | 'completed' | 'reversed';

export interface LedgerRefView {
  type: string;
  id: string;
}

export interface PresentedLedgerItem {
  id: string;
  delta: number;
  reason: string;
  ref_id: string | null;
  at: string;
  type: LedgerEntryType;
  status: LedgerEntryStatus;
  title: string;
  badge_label: string;
  ref: LedgerRefView | null;
}

export interface RawLedgerPresentationRow {
  id: string;
  delta: number;
  reason: string;
  ref_id: string | null;
  meta: unknown;
  created_at: Date;
}

function asMeta(meta: unknown): Record<string, unknown> {
  if (meta !== null && typeof meta === 'object' && !Array.isArray(meta)) {
    return meta as Record<string, unknown>;
  }
  return {};
}

function extractLevelNumber(meta: Record<string, unknown>, refId: string | null): number | null {
  const candidates = [meta.level, meta.to_level];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isInteger(val) && val > 0) {
      return val;
    }
  }
  if (refId) {
    const match = /(\d+)$/.exec(refId);
    if (match) {
      return Number(match[1]);
    }
  }
  return null;
}

export function extractShopItemIdFromMeta(meta: unknown): string | null {
  const m = asMeta(meta);
  return typeof m.item_id === 'string' && m.item_id.trim().length > 0 ? m.item_id.trim() : null;
}

function buildRef(type: string, refId: string | null): LedgerRefView | null {
  if (!refId || refId.trim().length === 0) {
    return null;
  }
  return { type, id: refId };
}

function isActivityReason(reason: string): boolean {
  return reason === 'run_verified' || reason === 'walk_verified' || reason === 'treadmill_verified';
}

function activityBaseTitle(reason: string, meta: Record<string, unknown>): string {
  if (typeof meta.run_name === 'string' && meta.run_name.trim().length > 0) {
    return meta.run_name.trim();
  }
  if (reason === 'walk_verified') return 'Walk reward';
  if (reason === 'treadmill_verified') return 'Treadmill reward';
  return 'Run reward';
}

/**
 * Formats an immutable ledger row plus its latest status history entry into the
 * backward-compatible public representation with presentation fields.
 */
export function presentLedgerItem(
  row: RawLedgerPresentationRow,
  latestStatus: LedgerEntryStatus | undefined,
  itemNamesById: ReadonlyMap<string, string>,
): PresentedLedgerItem {
  const status: LedgerEntryStatus = latestStatus ?? 'completed';
  const meta = asMeta(row.meta);
  const at = row.created_at.toISOString();

  if (status === 'reversed') {
    const refType = isActivityReason(row.reason) ? 'activity' : 'transaction';
    return {
      id: row.id,
      delta: row.delta,
      reason: row.reason,
      ref_id: row.ref_id,
      at,
      type: 'reversal',
      status: 'reversed',
      title: isActivityReason(row.reason)
        ? `${activityBaseTitle(row.reason, meta)} reversed`
        : 'Transaction reversed',
      badge_label: 'Reversed',
      ref: buildRef(refType, row.ref_id),
    };
  }

  if (isActivityReason(row.reason)) {
    const badgeLabel =
      status === 'held' ? 'Held' : status === 'released' ? 'Released' : 'Run reward';
    return {
      id: row.id,
      delta: row.delta,
      reason: row.reason,
      ref_id: row.ref_id,
      at,
      type: 'run_reward',
      status,
      title: activityBaseTitle(row.reason, meta),
      badge_label: badgeLabel,
      ref: buildRef('activity', row.ref_id),
    };
  }

  if (row.reason === 'level_clear') {
    const level = extractLevelNumber(meta, row.ref_id);
    return {
      id: row.id,
      delta: row.delta,
      reason: row.reason,
      ref_id: row.ref_id,
      at,
      type: 'level_reward',
      status,
      title: level !== null ? `Level ${level} cleared` : 'Level reward',
      badge_label: 'Level reward',
      ref: buildRef('level', row.ref_id),
    };
  }

  if (row.reason === 'level_skip') {
    const level = extractLevelNumber(meta, row.ref_id);
    return {
      id: row.id,
      delta: row.delta,
      reason: row.reason,
      ref_id: row.ref_id,
      at,
      type: 'skip_cost',
      status,
      title: level !== null ? `Skip level ${level}` : 'Skip level',
      badge_label: 'Skip cost',
      ref: buildRef('level', row.ref_id),
    };
  }

  if (row.reason === 'shop_purchase' || row.reason === 'streak_freeze') {
    const itemId = extractShopItemIdFromMeta(meta);
    const metaName =
      typeof meta.item_name === 'string' && meta.item_name.trim().length > 0
        ? meta.item_name.trim()
        : null;
    const lookedUpName = itemId ? (itemNamesById.get(itemId) ?? null) : null;
    const fallbackName = row.reason === 'streak_freeze' ? 'Streak freeze' : 'Shop purchase';
    return {
      id: row.id,
      delta: row.delta,
      reason: row.reason,
      ref_id: row.ref_id,
      at,
      type: 'purchase',
      status,
      title: metaName ?? lookedUpName ?? fallbackName,
      badge_label: 'Purchase',
      ref: buildRef('purchase', row.ref_id),
    };
  }

  if (row.reason === 'adjustment') {
    return {
      id: row.id,
      delta: row.delta,
      reason: row.reason,
      ref_id: row.ref_id,
      at,
      type: 'admin_adjustment',
      status,
      title: row.delta >= 0 ? 'Admin coin credit' : 'Admin coin debit',
      badge_label: 'Admin adjustment',
      ref: buildRef('adjustment', row.ref_id),
    };
  }

  if (row.reason === 'refund') {
    return {
      id: row.id,
      delta: row.delta,
      reason: row.reason,
      ref_id: row.ref_id,
      at,
      type: 'refund',
      status,
      title: 'Coin refund',
      badge_label: 'Refund',
      ref: buildRef('refund', row.ref_id),
    };
  }

  if (row.reason === 'merge_transfer') {
    return {
      id: row.id,
      delta: row.delta,
      reason: row.reason,
      ref_id: row.ref_id,
      at,
      type: 'other',
      status,
      title: row.delta >= 0 ? 'Guest wallet merged' : 'Merged to user account',
      badge_label: 'Account merge',
      ref: buildRef('merge', row.ref_id),
    };
  }

  return {
    id: row.id,
    delta: row.delta,
    reason: row.reason,
    ref_id: row.ref_id,
    at,
    type: 'other',
    status,
    title: 'Wallet transaction',
    badge_label: 'Other',
    ref: buildRef('other', row.ref_id),
  };
}
