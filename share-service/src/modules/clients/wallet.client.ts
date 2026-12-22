import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { UpstreamUnavailableError } from './activity.client';

export interface WalletShopItemSummary {
  id: string;
  name: string;
  category: string;
  price: number;
  is_active: boolean;
  is_pro_only: boolean;
  is_consumable: boolean;
  preview: Record<string, unknown>;
}

export interface WalletOwnedItemSummary {
  item_id: string;
  category: string;
  quantity: number;
  equipped: boolean;
}

@Injectable()
export class WalletClient {
  constructor(private readonly config: AppConfig) {}

  async getShopItems(category = 'card_theme'): Promise<WalletShopItemSummary[]> {
    const url = `${this.config.walletUrl}/internal/shop/items?category=${encodeURIComponent(category)}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Internal-Token': this.config.walletInternalToken,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
      });
    } catch (err) {
      throw new UpstreamUnavailableError(
        'wallet',
        `Wallet shop items lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    if (!res.ok) {
      throw new UpstreamUnavailableError(
        'wallet',
        `Wallet shop items lookup returned HTTP ${res.status}`,
      );
    }

    const body = (await res.json()) as {
      data?: { items?: WalletShopItemSummary[] };
      items?: WalletShopItemSummary[];
    };
    const unwrapped = body?.data ?? body;
    return Array.isArray(unwrapped?.items) ? unwrapped.items : [];
  }

  async getOwnedItems(ownerId: string): Promise<WalletOwnedItemSummary[]> {
    const url = `${this.config.walletUrl}/internal/shop/owned?owner_id=${encodeURIComponent(ownerId)}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Internal-Token': this.config.walletInternalToken,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
      });
    } catch (err) {
      throw new UpstreamUnavailableError(
        'wallet',
        `Wallet owned items lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    if (!res.ok) {
      throw new UpstreamUnavailableError(
        'wallet',
        `Wallet owned items lookup returned HTTP ${res.status}`,
      );
    }

    const body = (await res.json()) as {
      data?: { items?: WalletOwnedItemSummary[] };
      items?: WalletOwnedItemSummary[];
    };
    const unwrapped = body?.data ?? body;
    return Array.isArray(unwrapped?.items) ? unwrapped.items : [];
  }
}
