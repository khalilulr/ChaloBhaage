import { Injectable } from '@nestjs/common';
import { Prisma, Purchase, ShopItem } from '@prisma/client';
import { RequestSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { AdminActor } from '../../common/guards/admin.guard';
import {
  generateConsumableUsageId,
  generateEventId,
  generatePurchaseId,
  generateShopAuditId,
} from '../../common/ids/generate-id';
import {
  buildLedgerIdempotencyKey,
  computeRequestFingerprint,
  decideApiIdempotency,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ConcurrentIdempotencySignal, LedgerService, OwnerType } from '../ledger/ledger.service';
import { AdminCreateShopItemDto, AdminUpdateShopItemDto } from './dto/shop.dto';

export type CannotBuyReason =
  'owned' | 'pro_only' | 'max_reached' | 'unavailable' | 'account_required' | null;

export interface ShopItemView {
  id: string;
  type: string;
  name: string;
  description: string;
  category: string;
  price: number;
  is_consumable: boolean;
  max_owned: number | null;
  is_pro_only: boolean;
  sort_order: number;
  preview: Record<string, unknown>;
  available_from: string | null;
  available_to: string | null;
  owned: boolean;
  owned_quantity: number;
  can_buy: boolean;
  cannot_buy_reason: CannotBuyReason;
}

export interface OwnedShopItemView {
  id: string;
  item_id: string;
  item_type: string;
  price: number;
  purchased_at: string;
  name: string;
  description: string;
  category: string;
  preview: Record<string, unknown>;
  is_consumable: boolean;
  quantity: number;
  equipped: boolean;
  equippable: boolean;
}

export interface PurchaseInput {
  owner_id: string;
  owner_type: OwnerType;
  is_pro?: boolean;
  item_id: string;
  idempotency_key: string;
  trace_id?: string;
}

export interface PurchaseResult {
  purchase: Purchase;
  balance: number;
  balance_before: number;
  balance_after: number;
  category: string;
  item: ShopItemView;
  replayed: boolean;
}

export interface UseConsumableInput {
  owner_id: string;
  item_id: string;
  quantity: number;
  ref_id?: string;
  idempotency_key: string;
  reason?: string;
}

export interface UseConsumableResult {
  usage_id: string;
  owner_id: string;
  item_id: string;
  quantity_used: number;
  remaining_quantity: number;
  replayed: boolean;
}

function asPreviewObject(value: Prisma.JsonValue | unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function isUniqueConstraintError(err: unknown, constraintHint?: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
    return false;
  }
  if (!constraintHint) {
    return true;
  }
  const metaTarget = String(err.meta?.target ?? '');
  return metaTarget.includes(constraintHint) || err.message.includes(constraintHint);
}

export function isShopItemAvailable(item: ShopItem, now = new Date()): boolean {
  if (!item.is_active) {
    return false;
  }
  if (item.available_from && item.available_from.getTime() > now.getTime()) {
    return false;
  }
  if (item.available_to && item.available_to.getTime() < now.getTime()) {
    return false;
  }
  return true;
}

export function buildShopItemView(
  item: ShopItem,
  ownedQuantity: number,
  subject: Pick<RequestSubject, 'sub_type' | 'premium'>,
  now = new Date(),
): ShopItemView {
  let canBuy = true;
  let cannotBuyReason: CannotBuyReason = null;

  if (!isShopItemAvailable(item, now)) {
    canBuy = false;
    cannotBuyReason = 'unavailable';
  } else if (subject.sub_type !== 'user') {
    canBuy = false;
    cannotBuyReason = 'account_required';
  } else if (item.is_pro_only && !subject.premium) {
    canBuy = false;
    cannotBuyReason = 'pro_only';
  } else if (!item.is_consumable) {
    const limit = item.max_owned ?? 1;
    if (ownedQuantity >= limit) {
      canBuy = false;
      cannotBuyReason = limit === 1 ? 'owned' : 'max_reached';
    }
  } else if (item.max_owned !== null && ownedQuantity >= item.max_owned) {
    canBuy = false;
    cannotBuyReason = 'max_reached';
  }

  return {
    id: item.id,
    type: item.category,
    name: item.name,
    description: item.description,
    category: item.category,
    price: item.price,
    is_consumable: item.is_consumable,
    max_owned: item.max_owned,
    is_pro_only: item.is_pro_only,
    sort_order: item.sort_order,
    preview: asPreviewObject(item.preview),
    available_from: item.available_from ? item.available_from.toISOString() : null,
    available_to: item.available_to ? item.available_to.toISOString() : null,
    owned: ownedQuantity > 0,
    owned_quantity: ownedQuantity,
    can_buy: canBuy,
    cannot_buy_reason: cannotBuyReason,
  };
}

@Injectable()
export class ShopService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly ledgerService: LedgerService,
  ) {}

  async getCatalogue(
    subject: Pick<RequestSubject, 'sub' | 'sub_type' | 'premium'> = {
      sub: '',
      sub_type: 'guest',
      premium: false,
    },
    now = new Date(),
  ): Promise<{ version: number; items: ShopItemView[] }> {
    const items = await this.prisma.shopItem.findMany({
      where: {
        is_active: true,
        OR: [{ available_from: null }, { available_from: { lte: now } }],
        AND: [{ OR: [{ available_to: null }, { available_to: { gte: now } }] }],
      },
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    });

    const ownedMap =
      subject.sub_type === 'user' && subject.sub
        ? await this.loadOwnedQuantities(this.prisma, subject.sub, items)
        : new Map<string, number>();

    return {
      version: 1,
      items: items.map((item) => buildShopItemView(item, ownedMap.get(item.id) ?? 0, subject, now)),
    };
  }

  async purchase(input: PurchaseInput): Promise<PurchaseResult> {
    if (input.owner_type !== 'user') {
      throw AppException.accountRequired('Shop purchases require a registered user account.');
    }

    const trimmedKey =
      typeof input.idempotency_key === 'string' ? input.idempotency_key.trim() : '';
    if (trimmedKey.length === 0) {
      throw AppException.idempotencyKeyRequired();
    }

    const scopedKey = buildLedgerIdempotencyKey({
      kind: 'api',
      owner_id: input.owner_id,
      key: trimmedKey,
    });
    const fingerprint = computeRequestFingerprint({
      op: 'shop_purchase',
      owner_id: input.owner_id,
      item_id: input.item_id,
    });

    const now = new Date();
    const subject: Pick<RequestSubject, 'sub_type' | 'premium'> = {
      sub_type: input.owner_type,
      premium: Boolean(input.is_pro),
    };

    try {
      return await this.txHelper.runInTransaction(async (tx) => {
        // Lock (owner, item) before reading ownership counts and wallet balance
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtext(${`shop:${input.owner_id}:${input.item_id}`}))
        `;

        const item = await tx.shopItem.findUnique({ where: { id: input.item_id } });
        if (!item) {
          throw AppException.itemNotFound();
        }

        const existingPurchase = await tx.purchase.findUnique({
          where: { idempotency_key: scopedKey },
        });
        if (existingPurchase) {
          return this.resolveExistingPurchase(
            tx,
            existingPurchase,
            item,
            subject,
            scopedKey,
            fingerprint,
          );
        }

        if (!isShopItemAvailable(item, now)) {
          throw AppException.itemUnavailable();
        }

        if (item.is_pro_only && !input.is_pro) {
          throw AppException.proRequired();
        }

        const ownedQuantity = await this.getOwnedQuantityForItem(tx, input.owner_id, item);
        if (!item.is_consumable) {
          const limit = item.max_owned ?? 1;
          if (ownedQuantity >= limit) {
            throw limit === 1 ? AppException.itemAlreadyOwned() : AppException.maxReached();
          }
        } else if (item.max_owned !== null && ownedQuantity >= item.max_owned) {
          throw AppException.maxReached();
        }

        const purchaseId = generatePurchaseId();
        const reason = item.category === 'streak_freeze' ? 'streak_freeze' : 'shop_purchase';

        const debitResult = await this.ledgerService.debitInTx(
          tx,
          {
            owner_id: input.owner_id,
            owner_type: input.owner_type,
            amount: item.price,
            reason,
            ref_id: purchaseId,
            idempotency_key: scopedKey,
            meta: {
              item_id: item.id,
              item_type: item.category,
              item_name: item.name,
            },
            trace_id: input.trace_id,
            fingerprint_override: fingerprint,
          },
          fingerprint,
        );

        if (debitResult.replayed) {
          const racedPurchase = await tx.purchase.findUnique({
            where: { idempotency_key: scopedKey },
          });
          if (racedPurchase) {
            return this.resolveExistingPurchase(
              tx,
              racedPurchase,
              item,
              subject,
              scopedKey,
              fingerprint,
            );
          }
        }

        const purchase = await tx.purchase.create({
          data: {
            id: purchaseId,
            owner_id: input.owner_id,
            item_id: item.id,
            item_type: item.category,
            price: item.price,
            ledger_id: debitResult.ledger.id,
            idempotency_key: scopedKey,
          },
        });

        const eventId = generateEventId();
        await tx.outbox.create({
          data: {
            id: eventId,
            topic: 'shop.purchased',
            payload: {
              event_id: eventId,
              type: 'shop.purchased',
              version: 1,
              occurred_at: new Date().toISOString(),
              producer: 'wallet-service',
              trace_id: input.trace_id ?? eventId,
              payload: {
                user_id: input.owner_id,
                purchase_id: purchase.id,
                item_id: purchase.item_id,
                item_type: purchase.item_type,
              },
            } as Prisma.InputJsonValue,
          },
        });

        const updatedOwned = ownedQuantity + 1;
        const balanceAfter = debitResult.balance;
        const balanceBefore = debitResult.balance_before ?? balanceAfter + item.price;

        return {
          purchase,
          balance: balanceAfter,
          balance_before: balanceBefore,
          balance_after: balanceAfter,
          category: item.category,
          item: buildShopItemView(item, updatedOwned, subject, now),
          replayed: false,
        };
      });
    } catch (err) {
      if (err instanceof ConcurrentIdempotencySignal) {
        return this.handleReplayLookup(scopedKey, fingerprint, subject);
      }
      if (isUniqueConstraintError(err, 'purchases_idempotency_key_key')) {
        return this.handleReplayLookup(scopedKey, fingerprint, subject);
      }
      throw err;
    }
  }

  private async handleReplayLookup(
    scopedKey: string,
    fingerprint: string,
    subject: Pick<RequestSubject, 'sub_type' | 'premium'>,
  ): Promise<PurchaseResult> {
    const existingPurchase = await this.prisma.purchase.findUnique({
      where: { idempotency_key: scopedKey },
    });
    if (!existingPurchase) {
      throw AppException.idempotencyConflict();
    }
    const item = await this.prisma.shopItem.findUnique({
      where: { id: existingPurchase.item_id },
    });
    if (!item) {
      throw AppException.itemNotFound();
    }
    return this.resolveExistingPurchase(
      this.prisma,
      existingPurchase,
      item,
      subject,
      scopedKey,
      fingerprint,
    );
  }

  private async resolveExistingPurchase(
    client: Prisma.TransactionClient | PrismaService,
    existingPurchase: Purchase,
    item: ShopItem,
    subject: Pick<RequestSubject, 'sub_type' | 'premium'>,
    scopedKey: string,
    incomingFingerprint: string,
  ): Promise<PurchaseResult> {
    const existingFingerprint = computeRequestFingerprint({
      op: 'shop_purchase',
      owner_id: existingPurchase.owner_id,
      item_id: existingPurchase.item_id,
    });

    const decision = decideApiIdempotency({
      idempotency_key: scopedKey,
      incoming_fingerprint: incomingFingerprint,
      existing_record: {
        fingerprint: existingFingerprint,
        response: existingPurchase,
      },
    });

    if (decision.action === 'conflict') {
      throw AppException.idempotencyConflict();
    }
    if (decision.action === 'reject') {
      throw AppException.idempotencyKeyRequired();
    }

    const txArg = client === this.prisma ? undefined : (client as Prisma.TransactionClient);
    const [ledgerRow, currentBalance, ownedQuantity] = await Promise.all([
      client.ledger.findUnique({
        where: { id: existingPurchase.ledger_id },
        select: { meta: true },
      }),
      this.ledgerService.getBalance(existingPurchase.owner_id, txArg),
      this.getOwnedQuantityForItem(client, existingPurchase.owner_id, item),
    ]);

    const meta = asPreviewObject(ledgerRow?.meta);
    const balanceAfter =
      typeof meta._balance_after === 'number' ? meta._balance_after : currentBalance;
    const balanceBefore =
      typeof meta._balance_before === 'number'
        ? meta._balance_before
        : balanceAfter + existingPurchase.price;

    return {
      purchase: existingPurchase,
      balance: balanceAfter,
      balance_before: balanceBefore,
      balance_after: balanceAfter,
      category: item.category,
      item: buildShopItemView(item, ownedQuantity, subject),
      replayed: true,
    };
  }

  async listOwned(
    ownerId: string,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<OwnedShopItemView[]> {
    const [purchases, equippedRows] = await Promise.all([
      client.purchase.findMany({
        where: { owner_id: ownerId },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      }),
      client.userEquipped.findMany({
        where: { user_id: ownerId },
      }),
    ]);

    if (purchases.length === 0) {
      return [];
    }

    const itemIds = Array.from(new Set(purchases.map((p) => p.item_id)));
    const [shopItems, usageAggs] = await Promise.all([
      client.shopItem.findMany({
        where: { id: { in: itemIds } },
      }),
      client.consumableUsage.groupBy({
        by: ['item_id'],
        where: { owner_id: ownerId, item_id: { in: itemIds }, reverted_at: null },
        _sum: { quantity: true },
      }),
    ]);

    const shopMap = new Map(shopItems.map((i) => [i.id, i]));
    const usedMap = new Map(usageAggs.map((u) => [u.item_id, u._sum.quantity ?? 0]));
    const equippedMap = new Map(equippedRows.map((e) => [e.category, e.item_id]));

    // Group purchases by item_id (latest purchase represents metadata; quantities aggregate cleanly)
    const grouped = new Map<string, { latest: Purchase; count: number }>();
    for (const p of purchases) {
      const existing = grouped.get(p.item_id);
      if (!existing) {
        grouped.set(p.item_id, { latest: p, count: 1 });
      } else {
        existing.count += 1;
      }
    }

    const result: OwnedShopItemView[] = [];
    for (const [itemId, entry] of grouped.entries()) {
      const meta = shopMap.get(itemId);
      const isConsumable = meta ? meta.is_consumable : entry.latest.item_type === 'streak_freeze';
      const usedQty = isConsumable ? (usedMap.get(itemId) ?? 0) : 0;
      const quantity = isConsumable ? Math.max(0, entry.count - usedQty) : entry.count;
      if (quantity <= 0) {
        continue;
      }

      const category = meta ? meta.category : entry.latest.item_type;
      const equippable = !isConsumable && quantity > 0;
      const equipped = equippable && equippedMap.get(category) === itemId;

      result.push({
        id: entry.latest.id,
        item_id: entry.latest.item_id,
        item_type: entry.latest.item_type,
        price: entry.latest.price,
        purchased_at: entry.latest.created_at.toISOString(),
        name: meta?.name ?? entry.latest.item_id,
        description: meta?.description ?? '',
        category,
        preview: meta ? asPreviewObject(meta.preview) : {},
        is_consumable: isConsumable,
        quantity,
        equipped,
        equippable,
      });
    }

    return result;
  }

  async equipItem(userId: string, itemId: string, equipped: boolean): Promise<OwnedShopItemView[]> {
    return this.txHelper.runInTransaction(async (tx) => {
      const item = await tx.shopItem.findUnique({ where: { id: itemId } });
      if (!item) {
        throw AppException.itemNotFound();
      }
      if (item.is_consumable || item.category === 'streak_freeze') {
        throw AppException.itemNotEquippable('Consumable items cannot be equipped.');
      }

      const ownedCount = await tx.purchase.count({
        where: { owner_id: userId, item_id: itemId },
      });
      if (ownedCount <= 0) {
        throw AppException.itemNotOwned();
      }

      if (equipped) {
        await tx.userEquipped.upsert({
          where: { user_id_category: { user_id: userId, category: item.category } },
          create: {
            user_id: userId,
            category: item.category,
            item_id: item.id,
            updated_at: new Date(),
          },
          update: {
            item_id: item.id,
            updated_at: new Date(),
          },
        });
      } else {
        await tx.userEquipped.deleteMany({
          where: { user_id: userId, category: item.category, item_id: item.id },
        });
      }

      return this.listOwned(userId, tx);
    });
  }

  async listInternalShopItems(category?: string) {
    const trimmedCategory = typeof category === 'string' ? category.trim() : '';
    const items = await this.prisma.shopItem.findMany({
      ...(trimmedCategory ? { where: { category: trimmedCategory } } : {}),
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    });
    return { items: items.map((i) => this.formatAdminItem(i)) };
  }

  async consumeConsumable(input: UseConsumableInput): Promise<UseConsumableResult> {
    const trimmedKey =
      typeof input.idempotency_key === 'string' ? input.idempotency_key.trim() : '';
    if (trimmedKey.length === 0) {
      throw AppException.idempotencyKeyRequired();
    }

    const quantity = input.quantity ?? 1;
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw AppException.validationFailed('Consumable quantity must be a positive integer.');
    }

    return this.txHelper.runInTransaction(async (tx) => {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`consumable:${input.owner_id}:${input.item_id}`}))
      `;

      const existingUsage = await tx.consumableUsage.findUnique({
        where: { idempotency_key: trimmedKey },
      });
      if (existingUsage && !existingUsage.reverted_at) {
        if (
          existingUsage.owner_id !== input.owner_id ||
          existingUsage.item_id !== input.item_id ||
          existingUsage.quantity !== quantity
        ) {
          throw AppException.idempotencyConflict();
        }
        const item = await tx.shopItem.findUnique({ where: { id: input.item_id } });
        const remaining = item ? await this.getOwnedQuantityForItem(tx, input.owner_id, item) : 0;
        return {
          usage_id: existingUsage.id,
          owner_id: existingUsage.owner_id,
          item_id: existingUsage.item_id,
          quantity_used: existingUsage.quantity,
          remaining_quantity: remaining,
          replayed: true,
        };
      }

      const item = await tx.shopItem.findUnique({ where: { id: input.item_id } });
      if (!item) {
        throw AppException.itemNotFound();
      }
      if (!item.is_consumable) {
        throw AppException.validationFailed('Requested item is not consumable.');
      }

      const remaining = await this.getOwnedQuantityForItem(tx, input.owner_id, item);
      if (remaining < quantity) {
        throw AppException.insufficientConsumables(
          `Not enough ${item.name} available (remaining: ${remaining}, required: ${quantity}).`,
        );
      }

      const usage = existingUsage
        ? await tx.consumableUsage.update({
            where: { id: existingUsage.id },
            data: {
              owner_id: input.owner_id,
              item_id: item.id,
              quantity,
              ref_id: input.ref_id ?? null,
              reason: input.reason ?? 'used',
              reverted_at: null,
            },
          })
        : await tx.consumableUsage.create({
            data: {
              id: generateConsumableUsageId(),
              owner_id: input.owner_id,
              item_id: item.id,
              quantity,
              ref_id: input.ref_id ?? null,
              idempotency_key: trimmedKey,
              reason: input.reason ?? 'used',
            },
          });

      return {
        usage_id: usage.id,
        owner_id: usage.owner_id,
        item_id: usage.item_id,
        quantity_used: usage.quantity,
        remaining_quantity: remaining - quantity,
        replayed: false,
      };
    });
  }

  /**
   * Authoritative internal inventory lookup (shared source with GET /v1/shop/items & /owned).
   */
  async getConsumableInventory(itemId: string, ownerId?: string) {
    const item = await this.prisma.shopItem.findUnique({ where: { id: itemId } });
    if (!item) {
      throw AppException.itemNotFound();
    }
    const available =
      ownerId && ownerId.trim().length > 0
        ? await this.getOwnedQuantityForItem(this.prisma, ownerId.trim(), item)
        : 0;

    return {
      shop_item_id: item.id,
      price: item.price,
      is_active: item.is_active,
      is_consumable: item.is_consumable,
      available,
    };
  }

  /**
   * Compensating rollback of a consumable usage by idempotency_key.
   * Marks the usage row reverted_at instead of deleting it so audit history remains intact.
   */
  async releaseConsumable(input: { idempotency_key: string; reason?: string }) {
    const trimmedKey =
      typeof input.idempotency_key === 'string' ? input.idempotency_key.trim() : '';
    if (trimmedKey.length === 0) {
      throw AppException.idempotencyKeyRequired();
    }

    return this.txHelper.runInTransaction(async (tx) => {
      const existing = await tx.consumableUsage.findUnique({
        where: { idempotency_key: trimmedKey },
      });
      if (!existing) {
        return {
          released: false,
          replayed: false,
          usage_id: null,
          remaining_quantity: null,
        };
      }

      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`consumable:${existing.owner_id}:${existing.item_id}`}))
      `;

      const locked = await tx.consumableUsage.findUniqueOrThrow({
        where: { id: existing.id },
      });
      if (locked.reverted_at) {
        const item = await tx.shopItem.findUnique({ where: { id: locked.item_id } });
        const remaining = item
          ? await this.getOwnedQuantityForItem(tx, locked.owner_id, item)
          : null;
        return {
          released: true,
          replayed: true,
          usage_id: locked.id,
          remaining_quantity: remaining,
        };
      }

      await tx.consumableUsage.update({
        where: { id: locked.id },
        data: {
          reverted_at: new Date(),
          ...(input.reason ? { reason: input.reason } : {}),
        },
      });
      const item = await tx.shopItem.findUnique({ where: { id: locked.item_id } });
      const remaining = item ? await this.getOwnedQuantityForItem(tx, locked.owner_id, item) : null;

      return {
        released: true,
        replayed: false,
        usage_id: locked.id,
        remaining_quantity: remaining,
      };
    });
  }

  async adminListItems() {
    const items = await this.prisma.shopItem.findMany({
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
      include: {
        audit_logs: {
          orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
          take: 10,
        },
      },
    });
    return {
      items: items.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        category: item.category,
        price: item.price,
        is_consumable: item.is_consumable,
        max_owned: item.max_owned,
        is_pro_only: item.is_pro_only,
        is_active: item.is_active,
        sort_order: item.sort_order,
        preview: asPreviewObject(item.preview),
        available_from: item.available_from ? item.available_from.toISOString() : null,
        available_to: item.available_to ? item.available_to.toISOString() : null,
        created_at: item.created_at.toISOString(),
        updated_at: item.updated_at.toISOString(),
        audit_logs: item.audit_logs.map((log) => ({
          id: log.id,
          admin_id: log.admin_id,
          admin_role: log.admin_role,
          action: log.action,
          changes: log.changes,
          created_at: log.created_at.toISOString(),
        })),
      })),
    };
  }

  async adminCreateItem(dto: AdminCreateShopItemDto, actor: AdminActor) {
    if (actor.role !== 'super_admin') {
      throw AppException.adminRoleRequired('Creating shop items requires super_admin role.');
    }

    const availableFrom = dto.available_from ? new Date(dto.available_from) : null;
    const availableTo = dto.available_to ? new Date(dto.available_to) : null;
    if (availableFrom && availableTo && availableTo.getTime() < availableFrom.getTime()) {
      throw AppException.validationFailed('available_to must be on or after available_from.', [
        {
          field: 'available_to',
          rule: 'WINDOW_ORDER',
          message: 'available_to must be >= available_from',
        },
      ]);
    }

    try {
      return await this.txHelper.runInTransaction(async (tx) => {
        const created = await tx.shopItem.create({
          data: {
            id: dto.id,
            name: dto.name,
            description: dto.description ?? '',
            category: dto.category,
            price: dto.price,
            is_consumable: dto.is_consumable ?? false,
            max_owned: dto.max_owned === undefined ? (dto.is_consumable ? null : 1) : dto.max_owned,
            is_pro_only: dto.is_pro_only ?? false,
            is_active: dto.is_active ?? true,
            sort_order: dto.sort_order ?? 100,
            preview: (dto.preview ?? {}) as Prisma.InputJsonValue,
            available_from: availableFrom,
            available_to: availableTo,
          },
        });

        await tx.shopItemAuditLog.create({
          data: {
            id: generateShopAuditId(),
            item_id: created.id,
            admin_id: actor.admin_id,
            admin_role: actor.role,
            action: 'create',
            changes: {
              name: created.name,
              category: created.category,
              price: created.price,
              is_consumable: created.is_consumable,
              max_owned: created.max_owned,
              is_pro_only: created.is_pro_only,
              is_active: created.is_active,
              sort_order: created.sort_order,
              preview: created.preview,
              available_from: created.available_from?.toISOString() ?? null,
              available_to: created.available_to?.toISOString() ?? null,
            } as Prisma.InputJsonValue,
          },
        });

        return this.formatAdminItem(created);
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw AppException.validationFailed(`Shop item '${dto.id}' already exists.`, [
          { field: 'id', rule: 'UNIQUE', message: 'Shop item id already exists' },
        ]);
      }
      throw err;
    }
  }

  async adminUpdateItem(itemId: string, dto: AdminUpdateShopItemDto, actor: AdminActor) {
    return this.txHelper.runInTransaction(async (tx) => {
      const existing = await tx.shopItem.findUnique({ where: { id: itemId } });
      if (!existing) {
        throw AppException.itemNotFound();
      }

      const priceChanged = dto.price !== undefined && dto.price !== existing.price;
      const proChanged = dto.is_pro_only !== undefined && dto.is_pro_only !== existing.is_pro_only;

      if ((priceChanged || proChanged) && actor.role !== 'super_admin') {
        throw AppException.adminRoleRequired(
          'Only super_admin can change shop item price or Pro requirement.',
        );
      }

      const nextAvailableFrom =
        dto.available_from === undefined
          ? existing.available_from
          : dto.available_from === null
            ? null
            : new Date(dto.available_from);
      const nextAvailableTo =
        dto.available_to === undefined
          ? existing.available_to
          : dto.available_to === null
            ? null
            : new Date(dto.available_to);

      if (
        nextAvailableFrom &&
        nextAvailableTo &&
        nextAvailableTo.getTime() < nextAvailableFrom.getTime()
      ) {
        throw AppException.validationFailed('available_to must be on or after available_from.', [
          {
            field: 'available_to',
            rule: 'WINDOW_ORDER',
            message: 'available_to must be >= available_from',
          },
        ]);
      }

      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const recordChange = (field: string, fromVal: unknown, toVal: unknown) => {
        if (JSON.stringify(fromVal) !== JSON.stringify(toVal)) {
          changes[field] = { from: fromVal, to: toVal };
        }
      };

      if (dto.name !== undefined) recordChange('name', existing.name, dto.name);
      if (dto.description !== undefined)
        recordChange('description', existing.description, dto.description);
      if (dto.price !== undefined) recordChange('price', existing.price, dto.price);
      if (dto.is_pro_only !== undefined)
        recordChange('is_pro_only', existing.is_pro_only, dto.is_pro_only);
      if (dto.max_owned !== undefined) recordChange('max_owned', existing.max_owned, dto.max_owned);
      if (dto.is_active !== undefined) recordChange('is_active', existing.is_active, dto.is_active);
      if (dto.sort_order !== undefined)
        recordChange('sort_order', existing.sort_order, dto.sort_order);
      if (dto.preview !== undefined) recordChange('preview', existing.preview, dto.preview);
      if (dto.available_from !== undefined) {
        recordChange(
          'available_from',
          existing.available_from?.toISOString() ?? null,
          nextAvailableFrom?.toISOString() ?? null,
        );
      }
      if (dto.available_to !== undefined) {
        recordChange(
          'available_to',
          existing.available_to?.toISOString() ?? null,
          nextAvailableTo?.toISOString() ?? null,
        );
      }

      const updated = await tx.shopItem.update({
        where: { id: itemId },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.price !== undefined ? { price: dto.price } : {}),
          ...(dto.is_pro_only !== undefined ? { is_pro_only: dto.is_pro_only } : {}),
          ...(dto.max_owned !== undefined ? { max_owned: dto.max_owned } : {}),
          ...(dto.is_active !== undefined ? { is_active: dto.is_active } : {}),
          ...(dto.sort_order !== undefined ? { sort_order: dto.sort_order } : {}),
          ...(dto.preview !== undefined ? { preview: dto.preview as Prisma.InputJsonValue } : {}),
          ...(dto.available_from !== undefined ? { available_from: nextAvailableFrom } : {}),
          ...(dto.available_to !== undefined ? { available_to: nextAvailableTo } : {}),
          updated_at: new Date(),
        },
      });

      if (Object.keys(changes).length > 0) {
        await tx.shopItemAuditLog.create({
          data: {
            id: generateShopAuditId(),
            item_id: itemId,
            admin_id: actor.admin_id,
            admin_role: actor.role,
            action: 'update',
            changes: changes as Prisma.InputJsonValue,
          },
        });
      }

      return this.formatAdminItem(updated);
    });
  }

  private formatAdminItem(item: ShopItem) {
    return {
      id: item.id,
      name: item.name,
      description: item.description,
      category: item.category,
      price: item.price,
      is_consumable: item.is_consumable,
      max_owned: item.max_owned,
      is_pro_only: item.is_pro_only,
      is_active: item.is_active,
      sort_order: item.sort_order,
      preview: asPreviewObject(item.preview),
      available_from: item.available_from ? item.available_from.toISOString() : null,
      available_to: item.available_to ? item.available_to.toISOString() : null,
      created_at: item.created_at.toISOString(),
      updated_at: item.updated_at.toISOString(),
    };
  }

  private async loadOwnedQuantities(
    client: Prisma.TransactionClient | PrismaService,
    ownerId: string,
    items: ShopItem[],
  ): Promise<Map<string, number>> {
    if (items.length === 0) {
      return new Map();
    }
    const itemIds = items.map((i) => i.id);
    const consumableIds = items.filter((i) => i.is_consumable).map((i) => i.id);

    const [purchaseCounts, usageSums] = await Promise.all([
      client.purchase.groupBy({
        by: ['item_id'],
        where: { owner_id: ownerId, item_id: { in: itemIds } },
        _count: { _all: true },
      }),
      consumableIds.length > 0
        ? client.consumableUsage.groupBy({
            by: ['item_id'],
            where: { owner_id: ownerId, item_id: { in: consumableIds }, reverted_at: null },
            _sum: { quantity: true },
          })
        : Promise.resolve([]),
    ]);

    const usedMap = new Map(usageSums.map((u) => [u.item_id, u._sum.quantity ?? 0]));
    const result = new Map<string, number>();
    for (const row of purchaseCounts) {
      const used = usedMap.get(row.item_id) ?? 0;
      result.set(row.item_id, Math.max(0, row._count._all - used));
    }
    return result;
  }

  private async getOwnedQuantityForItem(
    client: Prisma.TransactionClient | PrismaService,
    ownerId: string,
    item: ShopItem,
  ): Promise<number> {
    const purchased = await client.purchase.count({
      where: { owner_id: ownerId, item_id: item.id },
    });
    if (!item.is_consumable) {
      return purchased;
    }
    const usedAgg = await client.consumableUsage.aggregate({
      where: { owner_id: ownerId, item_id: item.id, reverted_at: null },
      _sum: { quantity: true },
    });
    return Math.max(0, purchased - (usedAgg._sum.quantity ?? 0));
  }
}
