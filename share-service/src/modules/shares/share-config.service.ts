import { Injectable } from '@nestjs/common';
import { Prisma, ShareConfig, ShareTheme } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { CARD_HEIGHT, CARD_WIDTH, DEFAULT_THEME_COLORS, ShareThemeColors } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { UpstreamUnavailableError } from '../clients/activity.client';
import { WalletClient } from '../clients/wallet.client';

export interface ShareConfigSnapshot {
  route_trim_m: number;
  route_jitter_ratio: number;
  route_max_points: number;
  expires_after_days: number | null;
  toggles: {
    route: { default: boolean };
    pace: { default: boolean };
    coins: { default: boolean };
    podium: { default: boolean };
  };
  card: { width: number; height: number };
  public_base_url: string;
}

export interface ResolvedShareTheme {
  id: string;
  name: string;
  shop_item_id: string | null;
  price: number | null;
  colors: ShareThemeColors;
}

const DEFAULT_TOGGLES: ShareConfigSnapshot['toggles'] = {
  route: { default: true },
  pace: { default: true },
  coins: { default: true },
  podium: { default: false },
};

const DEFAULT_CHALK_THEME: ShareTheme = {
  id: 'chalk',
  name: 'Chalk',
  shop_item_id: null,
  colors: DEFAULT_THEME_COLORS as unknown as Prisma.JsonValue,
  is_active: true,
  sort_order: 10,
  created_at: new Date(0),
  updated_at: new Date(0),
};

export function parseThemeColors(raw: Prisma.JsonValue | unknown): ShareThemeColors {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_THEME_COLORS };
  }
  const obj = raw as Record<string, unknown>;
  const pick = (key: keyof ShareThemeColors, fallback: string) =>
    typeof obj[key] === 'string' && obj[key] ? String(obj[key]) : fallback;

  return {
    background: pick('background', DEFAULT_THEME_COLORS.background),
    surface: pick('surface', DEFAULT_THEME_COLORS.surface),
    border: pick('border', DEFAULT_THEME_COLORS.border),
    text: pick('text', DEFAULT_THEME_COLORS.text),
    muted_text: pick('muted_text', DEFAULT_THEME_COLORS.muted_text),
    accent: pick('accent', DEFAULT_THEME_COLORS.accent),
    route_stroke: pick('route_stroke', DEFAULT_THEME_COLORS.route_stroke),
  };
}

function parseToggles(raw: Prisma.JsonValue | unknown): ShareConfigSnapshot['toggles'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_TOGGLES;
  }
  const obj = raw as Record<string, { default?: unknown }>;
  const boolDefault = (key: keyof ShareConfigSnapshot['toggles'], fb: boolean) => ({
    default: typeof obj[key]?.default === 'boolean' ? Boolean(obj[key].default) : fb,
  });
  return {
    route: boolDefault('route', true),
    pace: boolDefault('pace', true),
    coins: boolDefault('coins', true),
    podium: boolDefault('podium', false),
  };
}

@Injectable()
export class ShareConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly walletClient: WalletClient,
  ) {}

  async getRuntimeConfig(): Promise<ShareConfigSnapshot> {
    let row: ShareConfig | null = null;
    if (this.prisma.shareConfig?.findUnique) {
      row = await this.prisma.shareConfig.findUnique({ where: { id: 1 } });
    }

    return {
      route_trim_m: row?.route_trim_m ?? 150,
      route_jitter_ratio: row?.route_jitter_ratio ?? 0.03,
      route_max_points: row?.route_max_points ?? 48,
      expires_after_days: row?.expires_after_days ?? null,
      toggles: parseToggles(row?.toggles),
      card: {
        width: row?.card_width ?? CARD_WIDTH,
        height: row?.card_height ?? CARD_HEIGHT,
      },
      public_base_url: (row?.public_base_url?.trim() || this.config.publicBaseUrl).replace(
        /\/+$/,
        '',
      ),
    };
  }

  async getPublicConfig(): Promise<{
    themes: ResolvedShareTheme[];
    toggles: ShareConfigSnapshot['toggles'];
    card: { width: number; height: number };
    public_base_url: string;
  }> {
    const [runtime, rawThemes] = await Promise.all([
      this.getRuntimeConfig(),
      this.prisma.shareTheme?.findMany
        ? this.prisma.shareTheme.findMany({
            where: { is_active: true },
            orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
          })
        : Promise.resolve([DEFAULT_CHALK_THEME]),
    ]);

    const themes = rawThemes.length > 0 ? rawThemes : [DEFAULT_CHALK_THEME];
    const needsWallet = themes.some((t) => t.shop_item_id !== null);
    let shopPriceMap = new Map<string, number>();

    if (needsWallet) {
      try {
        const shopItems = await this.walletClient.getShopItems('card_theme');
        shopPriceMap = new Map(shopItems.map((i) => [i.id, i.price]));
      } catch (err) {
        if (err instanceof UpstreamUnavailableError) {
          throw AppException.serviceUnavailable('Shop theme prices are temporarily unavailable.');
        }
        throw err;
      }
    }

    return {
      themes: themes.map((t) => {
        const shopPrice = t.shop_item_id ? (shopPriceMap.get(t.shop_item_id) ?? null) : null;
        return {
          id: t.id,
          name: t.name,
          shop_item_id: t.shop_item_id && shopPrice !== null ? t.shop_item_id : null,
          price: shopPrice,
          colors: parseThemeColors(t.colors),
        };
      }),
      toggles: runtime.toggles,
      card: runtime.card,
      public_base_url: runtime.public_base_url,
    };
  }

  async resolveAndVerifyTheme(
    requestedThemeId: string | undefined,
    ownerId: string,
  ): Promise<ResolvedShareTheme> {
    const normalizedId =
      !requestedThemeId || requestedThemeId === 'default' ? 'chalk' : requestedThemeId.trim();

    let theme: ShareTheme | null = null;
    if (this.prisma.shareTheme?.findUnique) {
      theme = await this.prisma.shareTheme.findUnique({ where: { id: normalizedId } });
    } else if (normalizedId === 'chalk') {
      theme = DEFAULT_CHALK_THEME;
    }

    if (!theme || !theme.is_active) {
      throw AppException.validationFailed(`Unsupported share card theme: ${normalizedId}`, [
        { field: 'theme_id', rule: 'INVALID_THEME', message: `Unsupported theme: ${normalizedId}` },
      ]);
    }

    if (!theme.shop_item_id) {
      return {
        id: theme.id,
        name: theme.name,
        shop_item_id: null,
        price: null,
        colors: parseThemeColors(theme.colors),
      };
    }

    let ownedItems;
    try {
      ownedItems = await this.walletClient.getOwnedItems(ownerId);
    } catch (err) {
      if (err instanceof UpstreamUnavailableError) {
        throw AppException.serviceUnavailable('Wallet ownership check is temporarily unavailable.');
      }
      throw err;
    }

    const ownsTheme = ownedItems.some(
      (item) => item.item_id === theme.shop_item_id && item.quantity > 0,
    );

    if (!ownsTheme) {
      let price: number | null = null;
      try {
        const shopItems = await this.walletClient.getShopItems('card_theme');
        price = shopItems.find((i) => i.id === theme.shop_item_id)?.price ?? null;
      } catch {
        price = null;
      }
      throw AppException.themeNotOwned(theme.shop_item_id, price);
    }

    return {
      id: theme.id,
      name: theme.name,
      shop_item_id: theme.shop_item_id,
      price: null,
      colors: parseThemeColors(theme.colors),
    };
  }
}
