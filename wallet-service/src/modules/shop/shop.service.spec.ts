import { Prisma } from '@prisma/client';
import { ShopConfig } from '../../common/config/wallet-config.types';
import { ErrorCode } from '../../common/errors/error-codes';
import { ConcurrentIdempotencySignal, LedgerService } from '../ledger/ledger.service';
import { ShopController } from './shop.controller';
import { ShopService } from './shop.service';

const shopConfig: ShopConfig = {
  version: 1,
  items: [
    { id: 'theme_dusk', type: 'card_theme', name: 'Dusk', price: 150 },
    { id: 'route_amber', type: 'route_color', name: 'Amber', price: 60 },
    { id: 'streak_freeze', type: 'streak_freeze', name: 'Streak freeze', price: 100 },
  ],
};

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
      purchase: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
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

    const service = new ShopService(prisma as never, txHelper as never, ledgerService, {
      getConfig: () => shopConfig,
    });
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
    const now = new Date('2026-12-09T10:00:00Z');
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
    const replayed = await controller.purchase(
      { sub: 'u_1', sub_type: 'user', premium: false },
      { item_id: 'route_amber' },
      'k1',
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.purchase_id).toBe('pu_1');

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

    // Already owned non-consumable
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    prisma.purchase.findFirst.mockResolvedValueOnce(existing);
    await expect(
      service.purchase({
        owner_id: 'u_1',
        owner_type: 'user',
        item_id: 'route_amber',
        idempotency_key: 'k2',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ITEM_ALREADY_OWNED });

    // Concurrent debit replay signal caught outside tx
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    prisma.purchase.findFirst.mockResolvedValueOnce(null);
    ledgerService.debitInTx.mockRejectedValueOnce(
      new ConcurrentIdempotencySignal('api:u_1:k1', 'fp'),
    );
    prisma.purchase.findUnique.mockResolvedValueOnce(existing);
    const raceResolved = await service.purchase({
      owner_id: 'u_1',
      owner_type: 'user',
      item_id: 'route_amber',
      idempotency_key: 'k1',
    });
    expect(raceResolved.replayed).toBe(true);

    // Concurrent purchases_owned_once P2002 mapped to ITEM_ALREADY_OWNED
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    prisma.purchase.findFirst.mockResolvedValueOnce(null);
    ledgerService.debitInTx.mockResolvedValueOnce({
      ledger: { id: 'l_2' },
      balance: 140,
      replayed: false,
    });
    prisma.purchase.create.mockRejectedValueOnce(
      makeKnownPrismaError('P2002', 'purchases_owned_once'),
    );
    await expect(
      service.purchase({
        owner_id: 'u_1',
        owner_type: 'user',
        item_id: 'route_amber',
        idempotency_key: 'k3',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ITEM_ALREADY_OWNED });

    // Concurrent purchases_idempotency_key_key P2002 resolves existing
    prisma.purchase.findUnique.mockResolvedValueOnce(null);
    prisma.purchase.findFirst.mockResolvedValueOnce(null);
    ledgerService.debitInTx.mockResolvedValueOnce({
      ledger: { id: 'l_3' },
      balance: 140,
      replayed: false,
    });
    prisma.purchase.create.mockRejectedValueOnce(
      makeKnownPrismaError('P2002', 'purchases_idempotency_key_key'),
    );
    prisma.purchase.findUnique.mockResolvedValueOnce(existing);
    const dupKeyRes = await service.purchase({
      owner_id: 'u_1',
      owner_type: 'user',
      item_id: 'route_amber',
      idempotency_key: 'k1',
    });
    expect(dupKeyRes.replayed).toBe(true);
  });

  it('lists catalogue and owned purchases', async () => {
    const { prisma, controller } = setup();
    expect(controller.getItems()).toEqual(shopConfig);

    const now = new Date('2026-12-09T10:00:00Z');
    prisma.purchase.findMany.mockResolvedValueOnce([
      {
        id: 'pu_1',
        owner_id: 'u_1',
        item_id: 'route_amber',
        item_type: 'route_color',
        price: 60,
        ledger_id: 'l_1',
        idempotency_key: 'api:u_1:k1',
        created_at: now,
      },
    ]);
    const owned = await controller.getOwned({ sub: 'u_1', sub_type: 'user', premium: false });
    expect(owned).toEqual({
      items: [
        {
          id: 'pu_1',
          item_id: 'route_amber',
          item_type: 'route_color',
          price: 60,
          purchased_at: now.toISOString(),
        },
      ],
    });
  });
});
