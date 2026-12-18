import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import {
  COIN_CONFIG_PROVIDER,
  CoinConfigProvider,
} from '../../common/config/wallet-config.provider';
import { ActivityType, computeCoins, PaceBaselineState } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { decodeLedgerCursor, encodeLedgerCursor } from './cursor';
import {
  extractShopItemIdFromMeta,
  LedgerEntryStatus,
  presentLedgerItem,
  PresentedLedgerItem,
  RawLedgerPresentationRow,
} from './ledger-presentation';

export type PublicLedgerItem = PresentedLedgerItem;

export interface WalletSummaryView {
  balance: number;
  available: number;
  held: number;
  held_explanation: string;
  currency: 'coins';
  recent: PublicLedgerItem[];
}

const DEFAULT_HELD_EXPLANATION =
  'Coins from flagged runs stay on hold until verification or appeal review completes.';

export interface LedgerPageView {
  items: PublicLedgerItem[];
  next_cursor: string | null;
}

export interface DetailedWalletView {
  owner_id: string;
  balance: number;
  held: number;
  tiers: Array<{ type: string; tier: string }>;
  baselines: Array<{ type: string; runs_count: number; avg_pace_s_per_km: number | null }>;
  recent: PublicLedgerItem[];
  holds: Array<{
    id: string;
    activity_id: string;
    amount: number;
    state: string;
    resolution: string | null;
    created_at: string;
    resolved_at: string | null;
  }>;
}

@Injectable()
export class WalletQueryService {
  private readonly logger = new Logger(WalletQueryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfig,
    @Inject(COIN_CONFIG_PROVIDER) private readonly coinConfigProvider: CoinConfigProvider,
  ) {}

  async getWalletSummary(ownerId: string, recentLimit = 10): Promise<WalletSummaryView> {
    const [balRow, heldAgg, recentRows] = await Promise.all([
      this.prisma.balance.findUnique({
        where: { owner_id: ownerId },
        select: { balance: true },
      }),
      this.prisma.hold.aggregate({
        where: { owner_id: ownerId, state: 'held' },
        _sum: { amount: true },
      }),
      this.prisma.ledger.findMany({
        where: { owner_id: ownerId },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: recentLimit,
        select: {
          id: true,
          delta: true,
          reason: true,
          ref_id: true,
          meta: true,
          created_at: true,
        },
      }),
    ]);

    const balance = balRow?.balance ?? 0;
    const coinConfig = this.coinConfigProvider.getConfig();
    const recent = await this.presentLedgerRows(recentRows);

    return {
      balance,
      available: balance,
      held: heldAgg._sum.amount ?? 0,
      held_explanation: coinConfig.held_explanation ?? DEFAULT_HELD_EXPLANATION,
      currency: 'coins',
      recent,
    };
  }

  async getLedgerPage(ownerId: string, limit = 20, cursorStr?: string): Promise<LedgerPageView> {
    const cursor = cursorStr
      ? decodeLedgerCursor(cursorStr, this.appConfig.internalApiToken)
      : null;

    const rows = await this.prisma.ledger.findMany({
      where: cursor
        ? {
            owner_id: ownerId,
            OR: [
              { created_at: { lt: cursor.created_at } },
              { created_at: cursor.created_at, id: { lt: cursor.id } },
            ],
          }
        : { owner_id: ownerId },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        delta: true,
        reason: true,
        ref_id: true,
        meta: true,
        created_at: true,
      },
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows[pageRows.length - 1];
    const items = await this.presentLedgerRows(pageRows);

    return {
      items,
      next_cursor:
        hasMore && last
          ? encodeLedgerCursor(
              { created_at: last.created_at, id: last.id },
              this.appConfig.internalApiToken,
            )
          : null,
    };
  }

  private async presentLedgerRows(rows: RawLedgerPresentationRow[]): Promise<PublicLedgerItem[]> {
    if (rows.length === 0) {
      return [];
    }

    const ledgerIds = rows.map((r) => r.id);
    const shopItemIds = Array.from(
      new Set(
        rows
          .map((r) => extractShopItemIdFromMeta(r.meta))
          .filter((id): id is string => id !== null),
      ),
    );

    const [statusRows, shopItems] = await Promise.all([
      this.prisma.ledgerStatusHistory
        ? this.prisma.ledgerStatusHistory.findMany({
            where: { ledger_id: { in: ledgerIds } },
            orderBy: [{ ledger_id: 'asc' }, { created_at: 'desc' }, { id: 'desc' }],
            distinct: ['ledger_id'],
            select: { ledger_id: true, status: true },
          })
        : Promise.resolve([] as Array<{ ledger_id: string; status: string }>),
      shopItemIds.length > 0 && this.prisma.shopItem
        ? this.prisma.shopItem.findMany({
            where: { id: { in: shopItemIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([] as Array<{ id: string; name: string }>),
    ]);

    const statusMap = new Map<string, LedgerEntryStatus>(
      statusRows.map((s) => [s.ledger_id, s.status as LedgerEntryStatus]),
    );
    const itemNameMap = new Map<string, string>(shopItems.map((i) => [i.id, i.name]));

    return rows.map((row) => presentLedgerItem(row, statusMap.get(row.id), itemNameMap));
  }

  async getDetailedWallet(ownerId: string): Promise<DetailedWalletView> {
    const [summary, tiers, baselines, holds] = await Promise.all([
      this.getWalletSummary(ownerId, 20),
      this.prisma.ownerTier.findMany({
        where: { owner_id: ownerId },
        select: { type: true, tier: true },
        orderBy: { type: 'asc' },
      }),
      this.prisma.paceBaseline.findMany({
        where: { owner_id: ownerId },
        select: { type: true, runs_count: true, avg_pace_s_per_km: true },
        orderBy: { type: 'asc' },
      }),
      this.prisma.hold.findMany({
        where: { owner_id: ownerId },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: 20,
        select: {
          id: true,
          activity_id: true,
          amount: true,
          state: true,
          resolution: true,
          created_at: true,
          resolved_at: true,
        },
      }),
    ]);

    return {
      owner_id: ownerId,
      balance: summary.balance,
      held: summary.held,
      tiers,
      baselines: baselines.map((b) => ({
        type: b.type,
        runs_count: b.runs_count,
        avg_pace_s_per_km: b.avg_pace_s_per_km !== null ? Number(b.avg_pace_s_per_km) : null,
      })),
      recent: summary.recent,
      holds: holds.map((h) => ({
        id: h.id,
        activity_id: h.activity_id,
        amount: h.amount,
        state: h.state,
        resolution: h.resolution,
        created_at: h.created_at.toISOString(),
        resolved_at: h.resolved_at ? h.resolved_at.toISOString() : null,
      })),
    };
  }

  async estimateActivityCoins(input: {
    owner_id: string;
    type: ActivityType;
    distance_m: number;
    duration_s: number;
    avg_pace_s_per_km?: number | null;
  }) {
    const alias = await this.prisma.walletAlias.findUnique({
      where: { guest_id: input.owner_id },
      select: { user_id: true },
    });
    const effectiveOwnerId = alias ? alias.user_id : input.owner_id;

    let baseline: PaceBaselineState | null = null;
    let tier: string | null = null;

    if (input.type === 'run' || input.type === 'walk') {
      const [baselineRow, tierRow] = await Promise.all([
        this.prisma.paceBaseline.findUnique({
          where: { owner_id_type: { owner_id: effectiveOwnerId, type: input.type } },
        }),
        this.prisma.ownerTier.findUnique({
          where: { owner_id_type: { owner_id: effectiveOwnerId, type: input.type } },
        }),
      ]);
      if (baselineRow) {
        baseline = {
          runs_count: baselineRow.runs_count,
          avg_pace_s_per_km:
            baselineRow.avg_pace_s_per_km !== null ? Number(baselineRow.avg_pace_s_per_km) : null,
        };
      }
      tier = tierRow?.tier ?? null;
    }

    const result = computeCoins({
      type: input.type,
      distance_m: input.distance_m,
      duration_s: input.duration_s,
      avg_pace_s_per_km: input.avg_pace_s_per_km,
      baseline,
      tier,
      config: this.coinConfigProvider.getConfig(),
    });

    for (const warning of result.warnings) {
      this.logger.warn(
        { warning, owner_id: effectiveOwnerId, type: input.type },
        'Domain warning during dry-run coin estimate',
      );
    }

    return result;
  }

  async listReconciliationRuns(limit = 20) {
    const runs = await this.prisma.reconciliationRun.findMany({
      orderBy: [{ started_at: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return runs.map((r) => ({
      id: r.id,
      started_at: r.started_at.toISOString(),
      finished_at: r.finished_at ? r.finished_at.toISOString() : null,
      owners_checked: r.owners_checked,
      mismatches: r.mismatches,
      detail: r.detail,
    }));
  }
}
