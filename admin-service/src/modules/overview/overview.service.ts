import { Injectable } from '@nestjs/common';
import { AuthenticatedAdmin } from '../../common/types/admin.types';
import { DownstreamClient } from '../../downstream/downstream.client';

export type OverviewQueueSection =
  | {
      status: 'ok';
      open_count: number;
      has_more: boolean;
      oldest_created_at: string | null;
      oldest_age_seconds: number;
    }
  | { status: 'unavailable' };

export type OverviewReconciliationSection =
  { status: 'ok'; latest: unknown } | { status: 'unavailable' };

export type OverviewConfigSection =
  | { status: 'ok'; current_version: number | null; effective_at: string | null }
  | { status: 'unavailable' };

export interface OverviewResult {
  reviews: OverviewQueueSection;
  appeals: OverviewQueueSection;
  reconciliation: OverviewReconciliationSection;
  config: OverviewConfigSection;
}

interface QueueListResponse {
  items?: Array<{ created_at?: string }>;
  has_more?: boolean;
}

interface ReconciliationResponse {
  runs?: unknown[];
}

interface ConfigVersionsResponse {
  items?: Array<{ version?: number; effective_at?: string }>;
}

@Injectable()
export class OverviewService {
  constructor(private readonly downstream: DownstreamClient) {}

  async getOverview(admin: AuthenticatedAdmin, traceId?: string): Promise<OverviewResult> {
    const canVerification =
      admin.role === 'reviewer' || admin.role === 'support' || admin.role === 'super_admin';
    const canWallet = admin.role === 'support' || admin.role === 'super_admin';
    const canConfig = admin.role === 'config_admin' || admin.role === 'super_admin';

    const [reviewsRes, appealsRes, reconRes, configRes] = await Promise.allSettled([
      canVerification
        ? this.downstream.request<QueueListResponse>({
            service: 'verification',
            method: 'GET',
            path: '/admin/reviews',
            admin,
            query: { status: 'open', limit: 100 },
            traceId,
          })
        : Promise.reject(new Error('not permitted')),
      canVerification
        ? this.downstream.request<QueueListResponse>({
            service: 'verification',
            method: 'GET',
            path: '/admin/appeals',
            admin,
            query: { status: 'open', limit: 100 },
            traceId,
          })
        : Promise.reject(new Error('not permitted')),
      canWallet
        ? this.downstream.request<ReconciliationResponse>({
            service: 'wallet',
            method: 'GET',
            path: '/admin/reconciliation',
            admin,
            traceId,
          })
        : Promise.reject(new Error('not permitted')),
      canConfig
        ? this.downstream.request<ConfigVersionsResponse>({
            service: 'config',
            method: 'GET',
            path: '/admin/config/versions',
            admin,
            traceId,
          })
        : Promise.reject(new Error('not permitted')),
    ]);

    return {
      reviews: formatQueueSection(reviewsRes),
      appeals: formatQueueSection(appealsRes),
      reconciliation: formatReconciliationSection(reconRes),
      config: formatConfigSection(configRes),
    };
  }
}

function formatQueueSection(
  settled: PromiseSettledResult<QueueListResponse>,
): OverviewQueueSection {
  if (settled.status !== 'fulfilled' || !settled.value || !Array.isArray(settled.value.items)) {
    return { status: 'unavailable' };
  }
  const items = settled.value.items;
  const oldestCreatedAt = items[0]?.created_at ?? null;
  let oldestAgeSeconds = 0;
  if (oldestCreatedAt) {
    const ms = Date.now() - new Date(oldestCreatedAt).getTime();
    oldestAgeSeconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  }
  return {
    status: 'ok',
    open_count: items.length,
    has_more: Boolean(settled.value.has_more),
    oldest_created_at: oldestCreatedAt,
    oldest_age_seconds: oldestAgeSeconds,
  };
}

function formatReconciliationSection(
  settled: PromiseSettledResult<ReconciliationResponse>,
): OverviewReconciliationSection {
  if (settled.status !== 'fulfilled' || !settled.value || !Array.isArray(settled.value.runs)) {
    return { status: 'unavailable' };
  }
  return {
    status: 'ok',
    latest: settled.value.runs[0] ?? null,
  };
}

function formatConfigSection(
  settled: PromiseSettledResult<ConfigVersionsResponse>,
): OverviewConfigSection {
  if (settled.status !== 'fulfilled' || !settled.value || !Array.isArray(settled.value.items)) {
    return { status: 'unavailable' };
  }
  const items = settled.value.items;
  if (items.length === 0) {
    return { status: 'ok', current_version: null, effective_at: null };
  }
  const latest = items.reduce((best, cur) =>
    (cur.version ?? 0) >= (best.version ?? 0) ? cur : best,
  );
  return {
    status: 'ok',
    current_version: latest.version ?? null,
    effective_at: latest.effective_at ?? null,
  };
}
