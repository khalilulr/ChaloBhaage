import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { MS_PER_DAY } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AppleVerifier } from '../verifiers/apple.verifier';
import { FakeVerifier } from '../verifiers/fake.verifier';
import { GooglePlayVerifier } from '../verifiers/google-play.verifier';
import { StoreVerifierResolver } from '../verifiers/store-verifier.resolver';
import { AdminSubscriptionController } from './admin-subscription.controller';
import { InternalSubscriptionController } from './internal-subscription.controller';
import { SubscriptionController } from './subscription.controller';
import { SubscriptionPersistenceService } from './subscription-persistence.service';
import { SubscriptionQueryService } from './subscription-query.service';

describe('Subscription, Internal, and Admin Controllers & Services', () => {
  it('SubscriptionController rejects guest accounts with ACCOUNT_REQUIRED (403)', async () => {
    const queryService = { getUserSubscription: jest.fn() } as unknown as SubscriptionQueryService;
    const persistenceService = {
      verifyPurchase: jest.fn().mockRejectedValue(AppException.accountRequired()),
      restorePurchases: jest.fn().mockRejectedValue(AppException.accountRequired()),
    } as unknown as SubscriptionPersistenceService;

    const controller = new SubscriptionController(queryService, persistenceService);
    const guest = { sub: 'g_1', sub_type: 'guest' as const, premium: false };

    await expect(controller.getSubscription(guest)).rejects.toMatchObject({
      code: ErrorCode.ACCOUNT_REQUIRED,
    });
    await expect(
      controller.verify(
        guest,
        { store: 'google', product_id: 'pro', purchase_token: 'fake:active:30' },
        'k_1',
      ),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });
    await expect(controller.restore(guest, {})).rejects.toMatchObject({
      code: ErrorCode.ACCOUNT_REQUIRED,
    });
  });

  it('SubscriptionQueryService returns default and active subscription views and internal premium', async () => {
    const future = new Date(Date.now() + 10 * MS_PER_DAY);
    const prisma = {
      subscription: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'sub_1',
              user_id: 'u_1',
              store: 'google',
              product_id: 'pro_monthly',
              original_txn_id: 'txn_1',
              status: 'active',
              current_period_end: future,
              auto_renew: true,
              created_at: new Date(),
              updated_at: new Date(),
            },
          ]),
      },
      userPremium: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ user_id: 'u_1', premium: true, premium_until: future }),
      },
      receipt: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const queryService = new SubscriptionQueryService(prisma as unknown as PrismaService);
    const internalCtrl = new InternalSubscriptionController(queryService);

    expect(await queryService.getUserSubscription('u_empty')).toEqual({
      premium: false,
      status: null,
      product_id: null,
      current_period_end: null,
      auto_renew: false,
    });

    expect(await queryService.getUserSubscription('u_1')).toEqual({
      premium: true,
      status: 'active',
      product_id: 'pro_monthly',
      current_period_end: future.toISOString(),
      auto_renew: true,
    });

    expect(await internalCtrl.getUserPremium('u_empty')).toEqual({
      user_id: 'u_empty',
      premium: false,
      premium_until: null,
    });
    expect(await internalCtrl.getUserPremium('u_1')).toEqual({
      user_id: 'u_1',
      premium: true,
      premium_until: future.toISOString(),
    });
  });

  it('Admin grant makes user premium + emits event; revoke makes non-premium + emits event; enforces note 5..500', async () => {
    const subs: Array<Record<string, unknown>> = [];
    const receipts: Array<Record<string, unknown>> = [];
    const userPremium = new Map<
      string,
      { user_id: string; premium: boolean; premium_until: Date | null }
    >();
    const outbox: Array<{ id: string; topic: string; payload: Record<string, unknown> }> = [];

    const client = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      subscription: {
        create: jest.fn(async ({ data }) => {
          subs.push(data);
          return data;
        }),
        findMany: jest.fn(async ({ where }) => {
          if (where.status?.in) {
            return subs
              .filter((s) => s.user_id === where.user_id && where.status.in.includes(s.status))
              .map((s) => ({ id: s.id }));
          }
          return subs
            .filter((s) => s.user_id === where.user_id)
            .map((s) => ({ status: s.status, current_period_end: s.current_period_end }));
        }),
        updateMany: jest.fn(async ({ where, data }) => {
          let count = 0;
          for (const s of subs) {
            if (where.id.in.includes(s.id)) {
              Object.assign(s, data);
              count += 1;
            }
          }
          return { count };
        }),
      },
      receipt: {
        create: jest.fn(async ({ data }) => {
          receipts.push(data);
          return data;
        }),
        findMany: jest.fn(async () => receipts),
      },
      userPremium: {
        findUnique: jest.fn(async ({ where }) => userPremium.get(where.user_id) ?? null),
        upsert: jest.fn(async ({ where, create, update }) => {
          const next = userPremium.has(where.user_id)
            ? { user_id: where.user_id, ...update }
            : { ...create };
          userPremium.set(where.user_id, next);
          return next;
        }),
      },
      outbox: {
        create: jest.fn(async ({ data }) => {
          outbox.push(data);
          return data;
        }),
      },
    };

    const txHelper = {
      runInTransaction: jest.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn(client)),
    } as unknown as TransactionHelper;

    const resolver = new StoreVerifierResolver(
      { storeMode: 'fake' } as AppConfig,
      new FakeVerifier(),
      {} as GooglePlayVerifier,
      new AppleVerifier(),
    );
    const persistence = new SubscriptionPersistenceService(
      client as unknown as PrismaService,
      txHelper,
      resolver,
    );
    const query = new SubscriptionQueryService(client as unknown as PrismaService);
    const adminCtrl = new AdminSubscriptionController(persistence, query);

    const actorReq = { adminActor: { admin_id: 'adm_1', role: 'support' as const } } as never;

    await expect(
      adminCtrl.grant({ user_id: 'u_1', days: 15, note: '   ' }, actorReq),
    ).rejects.toMatchObject({ code: ErrorCode.NOTE_REQUIRED });

    await expect(
      adminCtrl.grant({ user_id: 'u_1', days: 15, note: 'tiny' }, actorReq),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });

    const granted = await adminCtrl.grant(
      { user_id: 'u_1', days: 15, note: 'Customer goodwill grant' },
      actorReq,
      'tr_grant',
    );
    expect(granted.subscription.store).toBe('admin');
    expect(granted.subscription.status).toBe('active');
    expect(granted.premium).toBe(true);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].payload).toMatchObject({
      type: 'premium.changed',
      payload: { user_id: 'u_1', premium: true },
    });

    const revoked = await adminCtrl.revoke(
      { user_id: 'u_1', note: 'Chargeback fraud detected' },
      actorReq,
      'tr_revoke',
    );
    expect(revoked.revoked_count).toBe(1);
    expect(revoked.premium).toBe(false);
    expect(revoked.premium_until).toBeNull();
    expect(outbox).toHaveLength(2);
    expect(outbox[1].payload).toMatchObject({
      type: 'premium.changed',
      payload: { user_id: 'u_1', premium: false, premium_until: null },
    });
  });

  it('restorePurchases re-verifies caller own purchases and rejects tokens owned by another user', async () => {
    const subs: Array<Record<string, unknown>> = [
      {
        id: 'sub_other',
        user_id: 'u_other',
        store: 'google',
        product_id: 'pro',
        original_txn_id: '',
        status: 'active',
        current_period_end: new Date(Date.now() + 10 * MS_PER_DAY),
        auto_renew: true,
        created_at: new Date(),
        updated_at: new Date(),
      },
    ];
    const fake = new FakeVerifier();
    const otherVerified = await fake.verify({
      store: 'google',
      product_id: 'pro',
      purchase_token: 'fake:active:10',
    });
    subs[0].original_txn_id = otherVerified.original_txn_id;

    const client = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      subscription: {
        findUnique: jest.fn(async ({ where }) => {
          return subs.find((s) => s.original_txn_id === where.original_txn_id) ?? null;
        }),
        findMany: jest.fn(async ({ where }) => subs.filter((s) => s.user_id === where.user_id)),
        create: jest.fn(async ({ data }) => {
          subs.push(data);
          return data;
        }),
        update: jest.fn(async ({ where, data }) => {
          const row = subs.find((s) => s.id === where.id)!;
          Object.assign(row, data);
          return row;
        }),
      },
      receipt: {
        create: jest.fn(async ({ data }) => data),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      userPremium: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(async ({ create }) => create),
      },
      outbox: {
        create: jest.fn(async ({ data }) => data),
      },
    };

    const txHelper = {
      runInTransaction: jest.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn(client)),
    } as unknown as TransactionHelper;

    const resolver = new StoreVerifierResolver(
      { storeMode: 'fake' } as AppConfig,
      fake,
      {} as GooglePlayVerifier,
      new AppleVerifier(),
    );
    const service = new SubscriptionPersistenceService(
      client as unknown as PrismaService,
      txHelper,
      resolver,
    );

    await expect(
      service.restorePurchases({
        userId: 'u_caller',
        subType: 'user',
        purchases: [{ store: 'google', product_id: 'pro', purchase_token: 'fake:active:10' }],
      }),
    ).rejects.toMatchObject({ code: ErrorCode.SUBSCRIPTION_OWNED_BY_OTHER });

    const ownRes = await service.restorePurchases({
      userId: 'u_caller',
      subType: 'user',
      purchases: [{ store: 'google', product_id: 'pro', purchase_token: 'fake:active:20' }],
    });
    expect(ownRes.premium).toBe(true);
    expect(ownRes.restored_count).toBe(1);
  });
});
