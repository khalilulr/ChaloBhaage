import { Prisma } from '@prisma/client';
import { ErrorCode } from '../../common/errors/error-codes';
import { ConcurrentIdempotencySignal, LedgerService } from '../ledger/ledger.service';
import { ShopController } from './shop.controller';
import { ShopService } from './shop.service';

const now = new Date('2026-12-09T10:00:00Z');

const dbShopItems = [
  {
    id: 'theme_dusk',
    name: 'Dusk',
    description: 'Warm dusk gradient theme.',
    category: 'card_theme',
    price: 150,
    is_consumable: false,
    max_owned: 1,
    is_pro_only: false,
    is_active: true,
    sort_order: 10,
    preview: { icon_key: 'card_theme_dusk', colors: ['#2D1B4E', '#F97316'] },
    available_from: null,
    available_to: null,
    created_at: now,
    updated_at: now,
  },
  {
    id: 'route_amber',
    name: 'Amber',
    description: 'Amber route color.',
    category: 'route_color',
    price: 60,
    is_consumable: false,
    max_owned: 1,
    is_pro_only: false,
    is_active: true,
    sort_order: 20,
    preview: { icon_key: 'route_color_amber', colors: ['#F59E0B'] },
    available_from: null,
    available_to: null,
    created_at: now,
    updated_at: now,
  },
  {
    id: 'streak_freeze',
    name: 'Streak freeze',
    description: 'Protect your streak.',
    category: 'streak_freeze',
    price: 100,
    is_consumable: true,
    max_owned: null,
    is_pro_only: false,
    is_active: true,
    sort_order: 30,
    preview: { icon_key: 'streak_freeze', colors: ['#38BDF8'] },
    available_from: null,
    available_to: null,
    created_at: now,
    updated_at: now,
  },
];

function makeKnownPrismaError(code: string, target: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code,
    clientVersion: '5.22.0',
    meta: { target },
  });
}

describe('ShopService & ShopController', () => {
  function setup() {
    const prisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      shopItem: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(dbShopItems.find((i) => i.id === where.id) ?? null),
        ),
        findMany: jest.fn().mockResolvedValue(dbShopItems),
        create: jest.fn(),
        update: jest.fn(),
      },
      purchase: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
      },
      consumableUsage: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
        groupBy: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      },
      userEquipped: {
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
      },
      shopItemAuditLog: {
        create: jest.fn(),
      },
      ledger: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ meta: { _balance_before: 260, _balance_after: 200 } }),
      },
      outbox: { create: jest.fn() },
    };
    const txHelper = {
      runInTransaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const ledgerService = {
      debitInTx: jest.fn(),
      getBalance: jest.fn().mockResolvedValue(200),
    } as unknown as LedgerService & { debitInTx: jest.Mock; getBalance: jest.Mock };

    const service = new ShopService(prisma as never, txHelper as never, ledgerService);
    const controller = new ShopController(service);
    return { prisma, txHelper, ledgerService, service, controller };
  }

  it('rejects guest accounts, missing idempotency key, and unknown items', async () => {
    const { service, controller } = setup();

    await expect(
      service.purchase({
        owner_id: 'g_1',
        owner_type: 'guest',
        item_id: 'route_amber',
        idempotency_key: 'k1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });

    await expect(
      controller.getOwned({ sub: 'g_1', sub_type: 'guest', premium: false }),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });

    await expect(
      controller.equipOwned({ sub: 'g_1', sub_type: 'guest', premium: false }, 'route_amber', {
        equipped: true,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });

    await expect(
      service.purchase({
        owner_id: 'u_1',
        owner_type: 'user',
        item_id: 'route_amber',
        idempotency_key: '   ',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_REQUIRED });

    await expect(
      service.purchase({
        owner_id: 'u_1',
        owner_type: 'user',
        item_id: 'nonexistent',
        idempotency_key: 'k1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ITEM_NOT_FOUND });
  });

  it('handles replay, conflict, already-owned, and race conditions cleanly', async () => {
    const { prisma, ledgerService, service, controller } = setup();
    const existing = {
      id: 'pu_1',
      owner_id: 'u_1',
      item_id: 'route_amber',
      item_type: 'route_color',
      price: 60,
      ledger_id: 'l_1',
      idempotency_key: 'api:u_1:k1',
      created_at: now,
    };

    // Replay on existing purchase
    prisma.purchase.findUnique.mockResolvedValueOnce(existing);
    prisma.purchase.count.mockResolvedValueOnce(1);
    const replayed = await controller.purchase(
      { sub: 'u_1', sub_type: 'user', premium: false },
      { item_id: 'route_amber' },
      'k1',
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.purchase_id).toBe('pu_1');
    expect(replayed.balance_before).toBe(260);
    expect(replayed.balance_after).toBe(200);
    expect(replayed.category).toBe('route_color');
    expect(replayed.item.owned).toBe(true);

    // Conflict when same key used for different item
    prisma.purchase.findUnique.mockResolvedValueOnce(existing);
    await expect(
      service.purchase({
        owner_id: 'u_1',
        owner_type: 'user',
        item_id: 'theme_dusk',
        idempotency_key: 'k1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });

    // Already owned non-consumable (max_owned = 1 -> ALREADY_OWNED)
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    prisma.purchase.count.mockResolvedValueOnce(1);
    await expect(
      service.purchase({
        owner_id: 'u_1',
        owner_type: 'user',
        item_id: 'route_amber',
        idempotency_key: 'k2',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ALREADY_OWNED });

    // Concurrent debit replay signal caught outside tx
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    prisma.purchase.count.mockResolvedValueOnce(0);
    ledgerService.debitInTx.mockRejectedValueOnce(
      new ConcurrentIdempotencySignal('api:u_1:k1', 'fp'),
    );
    prisma.purchase.findUnique.mockResolvedValueOnce(existing);
    prisma.purchase.count.mockResolvedValueOnce(1);
    const raceResolved = await service.purchase({
      owner_id: 'u_1',
      owner_type: 'user',
      item_id: 'route_amber',
      idempotency_key: 'k1',
    });
    expect(raceResolved.replayed).toBe(true);

    // Concurrent purchases_idempotency_key_key P2002 resolves existing
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    prisma.purchase.count.mockResolvedValueOnce(0);
    ledgerService.debitInTx.mockResolvedValueOnce({
      ledger: { id: 'l_3' },
      balance: 140,
      balance_before: 200,
      replayed: false,
    });
    prisma.purchase.create.mockRejectedValueOnce(
      makeKnownPrismaError('P2002', 'purchases_idempotency_key_key'),
    );
    prisma.purchase.findUnique.mockResolvedValueOnce(existing);
    prisma.purchase.count.mockResolvedValueOnce(1);
    const dupKeyRes = await service.purchase({
      owner_id: 'u_1',
      owner_type: 'user',
      item_id: 'route_amber',
      idempotency_key: 'k1',
    });
    expect(dupKeyRes.replayed).toBe(true);
  });

  it('computes per-user shop catalogue flags and enforces pro, window, max_owned, equip, and admin roles', async () => {
    const { prisma, controller, service } = setup();

    // Guest browsing: sees active items with can_buy = false & account_required
    const guestCat = await controller.getItems({ sub: 'g_1', sub_type: 'guest', premium: false });
    expect(guestCat.items).toHaveLength(3);
    expect(guestCat.items[0]).toMatchObject({
      id: 'theme_dusk',
      can_buy: false,
      cannot_buy_reason: 'account_required',
      owned: false,
      owned_quantity: 0,
    });

    // Pro-only & max_owned item flags
    const proItem = {
      ...dbShopItems[0],
      id: 'theme_pro',
      is_pro_only: true,
      max_owned: 2,
    };
    prisma.shopItem.findMany.mockResolvedValueOnce([proItem]);
    prisma.purchase.groupBy.mockResolvedValueOnce([{ item_id: 'theme_pro', _count: { _all: 0 } }]);
    const nonProCat = await controller.getItems({ sub: 'u_1', sub_type: 'user', premium: false });
    expect(nonProCat.items[0]).toMatchObject({
      can_buy: false,
      cannot_buy_reason: 'pro_only',
    });

    prisma.shopItem.findMany.mockResolvedValueOnce([proItem]);
    prisma.purchase.groupBy.mockResolvedValueOnce([{ item_id: 'theme_pro', _count: { _all: 2 } }]);
    const proMaxCat = await controller.getItems({ sub: 'u_1', sub_type: 'user', premium: true });
    expect(proMaxCat.items[0]).toMatchObject({
      owned: true,
      owned_quantity: 2,
      can_buy: false,
      cannot_buy_reason: 'max_reached',
    });

    // Non-Pro user attempting purchase of Pro item -> PRO_REQUIRED
    prisma.shopItem.findUnique.mockResolvedValueOnce(proItem);
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.purchase({
        owner_id: 'u_1',
        owner_type: 'user',
        is_pro: false,
        item_id: 'theme_pro',
        idempotency_key: 'pro-check-1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.PRO_REQUIRED });

    // Expired/inactive item -> ITEM_UNAVAILABLE
    prisma.shopItem.findUnique.mockResolvedValueOnce({ ...dbShopItems[0], is_active: false });
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.purchase({
        owner_id: 'u_1',
        owner_type: 'user',
        item_id: 'theme_dusk',
        idempotency_key: 'unavail-1',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ITEM_UNAVAILABLE });

    // Equip rejects consumable & non-owned
    await expect(service.equipItem('u_1', 'streak_freeze', true)).rejects.toMatchObject({
      code: ErrorCode.ITEM_NOT_EQUIPPABLE,
    });
    prisma.purchase.count.mockResolvedValueOnce(0);
    await expect(service.equipItem('u_1', 'route_amber', true)).rejects.toMatchObject({
      code: ErrorCode.ITEM_NOT_OWNED,
    });

    // Admin support cannot change price or is_pro_only
    await expect(
      service.adminCreateItem(
        { id: 'new_item', name: 'New', category: 'card_theme', price: 100 },
        { admin_id: 'adm_sup', role: 'support' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.ADMIN_ROLE_REQUIRED });

    await expect(
      service.adminUpdateItem(
        'theme_dusk',
        { price: 200 },
        { admin_id: 'adm_sup', role: 'support' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.ADMIN_ROLE_REQUIRED });
  });

  it('lists aggregated owned items with equip flags', async () => {
    const { prisma, controller } = setup();
    prisma.purchase.findMany.mockResolvedValueOnce([
      {
        id: 'pu_2',
        owner_id: 'u_1',
        item_id: 'streak_freeze',
        item_type: 'streak_freeze',
        price: 100,
        ledger_id: 'l_2',
        idempotency_key: 'api:u_1:k2',
        created_at: now,
      },
      {
        id: 'pu_1',
        owner_id: 'u_1',
        item_id: 'streak_freeze',
        item_type: 'streak_freeze',
        price: 100,
        ledger_id: 'l_1',
        idempotency_key: 'api:u_1:k1',
        created_at: now,
      },
      {
        id: 'pu_3',
        owner_id: 'u_1',
        item_id: 'route_amber',
        item_type: 'route_color',
        price: 60,
        ledger_id: 'l_3',
        idempotency_key: 'api:u_1:k3',
        created_at: now,
      },
    ]);
    prisma.userEquipped.findMany.mockResolvedValueOnce([
      { user_id: 'u_1', category: 'route_color', item_id: 'route_amber', updated_at: now },
    ]);
    prisma.consumableUsage.groupBy.mockResolvedValueOnce([
      { item_id: 'streak_freeze', _sum: { quantity: 1 } },
    ]);

    const owned = await controller.getOwned({ sub: 'u_1', sub_type: 'user', premium: false });
    expect(owned.items).toEqual([
      {
        id: 'pu_2',
        item_id: 'streak_freeze',
        item_type: 'streak_freeze',
        price: 100,
        purchased_at: now.toISOString(),
        name: 'Streak freeze',
        description: 'Protect your streak.',
        category: 'streak_freeze',
        preview: { icon_key: 'streak_freeze', colors: ['#38BDF8'] },
        is_consumable: true,
        quantity: 1,
        equipped: false,
        equippable: false,
      },
      {
        id: 'pu_3',
        item_id: 'route_amber',
        item_type: 'route_color',
        price: 60,
        purchased_at: now.toISOString(),
        name: 'Amber',
        description: 'Amber route color.',
        category: 'route_color',
        preview: { icon_key: 'route_color_amber', colors: ['#F59E0B'] },
        is_consumable: false,
        quantity: 1,
        equipped: true,
        equippable: true,
      },
    ]);
  });

  it('reports consumable inventory and supports idempotent compensating release', async () => {
    const { prisma, service } = setup();
    prisma.purchase.count.mockResolvedValue(2);
    prisma.consumableUsage.aggregate.mockResolvedValue({ _sum: { quantity: 1 } });

    const inv = await service.getConsumableInventory('streak_freeze', 'u_1');
    expect(inv).toEqual({
      shop_item_id: 'streak_freeze',
      price: 100,
      is_active: true,
      is_consumable: true,
      available: 1,
    });

    // Release unknown key -> no-op
    prisma.consumableUsage.findUnique.mockResolvedValueOnce(null);
    await expect(service.releaseConsumable({ idempotency_key: 'missing' })).resolves.toEqual({
      released: false,
      replayed: false,
      usage_id: null,
      remaining_quantity: null,
    });

    // Release existing non-reverted usage -> sets reverted_at and updates remaining
    const usageRow = {
      id: 'cu_1',
      owner_id: 'u_1',
      item_id: 'streak_freeze',
      quantity: 1,
      idempotency_key: 'freeze:u_1:k1',
      reason: 'streak_freeze_day',
      reverted_at: null as Date | null,
      created_at: now,
    };
    prisma.consumableUsage.findUnique.mockResolvedValueOnce(usageRow);
    prisma.consumableUsage.findUniqueOrThrow.mockResolvedValueOnce(usageRow);
    prisma.consumableUsage.aggregate.mockResolvedValueOnce({ _sum: { quantity: 0 } });
    const released = await service.releaseConsumable({
      idempotency_key: 'freeze:u_1:k1',
      reason: 'progression_tx_rollback',
    });
    expect(released).toEqual({
      released: true,
      replayed: false,
      usage_id: 'cu_1',
      remaining_quantity: 2,
    });
    expect(prisma.consumableUsage.update).toHaveBeenCalledWith({
      where: { id: 'cu_1' },
      data: {
        reverted_at: expect.any(Date),
        reason: 'progression_tx_rollback',
      },
    });

    // Replaying release on already-reverted row is idempotent
    const revertedRow = { ...usageRow, reverted_at: now };
    prisma.consumableUsage.findUnique.mockResolvedValueOnce(revertedRow);
    prisma.consumableUsage.findUniqueOrThrow.mockResolvedValueOnce(revertedRow);
    prisma.consumableUsage.aggregate.mockResolvedValueOnce({ _sum: { quantity: 0 } });
    const replayed = await service.releaseConsumable({ idempotency_key: 'freeze:u_1:k1' });
    expect(replayed).toEqual({
      released: true,
      replayed: true,
      usage_id: 'cu_1',
      remaining_quantity: 2,
    });
  });

  it('lists internal shop items filtered by category for peer services', async () => {
    const { prisma, service } = setup();
    (prisma.shopItem.findMany as jest.Mock).mockResolvedValueOnce([dbShopItems[0]]);

    const res = await service.listInternalShopItems('card_theme');
    expect(prisma.shopItem.findMany).toHaveBeenCalledWith({
      where: { category: 'card_theme' },
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    });
    expect(res.items).toHaveLength(1);
    expect(res.items[0].id).toBe('theme_dusk');
    expect(res.items[0].price).toBe(150);
  });
});
