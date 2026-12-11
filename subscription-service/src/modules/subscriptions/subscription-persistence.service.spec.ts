import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { MS_PER_DAY, SubscriptionStatus } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AppleVerifier } from '../verifiers/apple.verifier';
import { FakeVerifier } from '../verifiers/fake.verifier';
import { GooglePlayVerifier } from '../verifiers/google-play.verifier';
import { StoreVerifierResolver } from '../verifiers/store-verifier.resolver';
import { SubscriptionPersistenceService } from './subscription-persistence.service';

interface SubRow {
  id: string;
  user_id: string;
  store: string;
  product_id: string;
  original_txn_id: string;
  status: string;
  current_period_end: Date;
  auto_renew: boolean;
  created_at: Date;
  updated_at: Date;
}

interface UserPremiumRow {
  user_id: string;
  premium: boolean;
  premium_until: Date | null;
  updated_at: Date;
}

interface IdemRow {
  idempotency_key: string;
  user_id: string;
  fingerprint: string;
  response: unknown;
  created_at: Date;
}

function createInMemoryHarness() {
  const subscriptions: SubRow[] = [];
  const receipts: Array<Record<string, unknown>> = [];
  const userPremium = new Map<string, UserPremiumRow>();
  const idempotencyKeys = new Map<string, IdemRow>();
  const outbox: Array<{ id: string; topic: string; payload: Record<string, unknown> }> = [];

  const client = {
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO "idempotency_keys"')) {
        const [key, userId, fingerprint, rawResponse] = values as [string, string, string, string];
        if (idempotencyKeys.has(key)) {
          return 0;
        }
        idempotencyKeys.set(key, {
          idempotency_key: key,
          user_id: userId,
          fingerprint,
          response: JSON.parse(rawResponse),
          created_at: new Date(),
        });
        return 1;
      }
      return 0;
    }),
    idempotencyKey: {
      findUnique: jest.fn(async ({ where }: { where: { idempotency_key: string } }) => {
        return idempotencyKeys.get(where.idempotency_key) ?? null;
      }),
      findUniqueOrThrow: jest.fn(async ({ where }: { where: { idempotency_key: string } }) => {
        const row = idempotencyKeys.get(where.idempotency_key);
        if (!row) throw new Error('Not found');
        return row;
      }),
    },
    subscription: {
      findUnique: jest.fn(async ({ where }: { where: { original_txn_id: string } }) => {
        return subscriptions.find((s) => s.original_txn_id === where.original_txn_id) ?? null;
      }),
      findMany: jest.fn(async ({ where }: { where: { user_id: string } }) => {
        return subscriptions
          .filter((s) => s.user_id === where.user_id)
          .map((s) => ({ status: s.status, current_period_end: s.current_period_end }));
      }),
      create: jest.fn(async ({ data }: { data: SubRow }) => {
        subscriptions.push(data);
        return data;
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<SubRow> }) => {
        const row = subscriptions.find((s) => s.id === where.id);
        if (!row) throw new Error('Not found');
        Object.assign(row, data);
        return row;
      }),
    },
    receipt: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        receipts.push(data);
        return data;
      }),
    },
    userPremium: {
      findUnique: jest.fn(async ({ where }: { where: { user_id: string } }) => {
        return userPremium.get(where.user_id) ?? null;
      }),
      upsert: jest.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { user_id: string };
          create: UserPremiumRow;
          update: Omit<UserPremiumRow, 'user_id'>;
        }) => {
          const existing = userPremium.get(where.user_id);
          const next: UserPremiumRow = existing
            ? { user_id: where.user_id, ...update }
            : { ...create };
          userPremium.set(where.user_id, next);
          return next;
        },
      ),
    },
    outbox: {
      create: jest.fn(
        async ({
          data,
        }: {
          data: { id: string; topic: string; payload: Record<string, unknown> };
        }) => {
          outbox.push(data);
          return data;
        },
      ),
    },
  };

  const txHelper = {
    runInTransaction: jest.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn(client)),
  } as unknown as TransactionHelper;

  const config = { storeMode: 'fake' } as AppConfig;
  const resolver = new StoreVerifierResolver(
    config,
    new FakeVerifier(),
    {} as GooglePlayVerifier,
    new AppleVerifier(),
  );
  const service = new SubscriptionPersistenceService(
    client as unknown as PrismaService,
    txHelper,
    resolver,
  );

  return { service, client, subscriptions, receipts, userPremium, idempotencyKeys, outbox };
}

describe('SubscriptionPersistenceService (FakeVerifier flow & events)', () => {
  const now = new Date('2026-12-09T12:00:00.000Z');

  it('persists FakeVerifier subscription, receipt, user_premium and emits premium.changed only when value changes', async () => {
    const { service, subscriptions, receipts, userPremium, outbox } = createInMemoryHarness();

    // false -> true emits 1 premium.changed event
    const first = await service.verifyPurchase({
      userId: 'u_1',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:active:30',
      idempotencyKey: 'k_1',
      traceId: 'tr_1',
      now,
    });

    expect(first.premium).toBe(true);
    expect(first.premium_until).toBe(new Date(now.getTime() + 30 * MS_PER_DAY).toISOString());
    expect(subscriptions).toHaveLength(1);
    expect(receipts).toHaveLength(1);
    expect(userPremium.get('u_1')?.premium).toBe(true);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      topic: 'premium.changed',
      payload: {
        type: 'premium.changed',
        version: 1,
        producer: 'subscription-service',
        trace_id: 'tr_1',
        payload: {
          user_id: 'u_1',
          premium: true,
          premium_until: new Date(now.getTime() + 30 * MS_PER_DAY).toISOString(),
        },
      },
    });

    // Adding another active/grace subscription keeps premium=true -> emits NO new event
    const second = await service.verifyPurchase({
      userId: 'u_1',
      subType: 'user',
      store: 'google',
      productId: 'pro_yearly',
      purchaseToken: 'fake:grace:60',
      idempotencyKey: 'k_2',
      now,
    });

    expect(second.premium).toBe(true);
    expect(second.premium_until).toBe(new Date(now.getTime() + 60 * MS_PER_DAY).toISOString());
    expect(outbox).toHaveLength(1);

    // Non-qualifying subscription for another user (false -> false) emits NO event
    const third = await service.verifyPurchase({
      userId: 'u_2',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:expired:-1',
      idempotencyKey: 'k_3',
      now,
    });
    expect(third.premium).toBe(false);
    expect(third.premium_until).toBeNull();
    expect(outbox).toHaveLength(1);
  });

  it('emits premium.changed(false) when a user subscription transitions from active to refunded', async () => {
    const { service, client, outbox, subscriptions } = createInMemoryHarness();

    await service.verifyPurchase({
      userId: 'u_1',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:active:30',
      idempotencyKey: 'k_1',
      now,
    });
    expect(outbox).toHaveLength(1);

    const txnId = subscriptions[0].original_txn_id;
    const updated = await service.upsertSubscriptionAndRecomputeInTx(client as never, {
      userId: 'u_1',
      store: 'google',
      productId: 'pro_monthly',
      originalTxnId: txnId,
      status: 'refunded',
      currentPeriodEnd: new Date(now.getTime() + 30 * MS_PER_DAY),
      autoRenew: false,
      rawReceipt: { reason: 'refund' },
      traceId: 'tr_refund',
      now,
    });

    expect(updated.recompute).toEqual({
      premium: false,
      premium_until: null,
      event_emitted: true,
    });
    expect(outbox).toHaveLength(2);
    expect(outbox[1].payload).toMatchObject({
      type: 'premium.changed',
      payload: { user_id: 'u_1', premium: false, premium_until: null },
    });
  });

  it('rejects a purchase token bound to another user with SUBSCRIPTION_OWNED_BY_OTHER (409)', async () => {
    const { service, subscriptions, userPremium, outbox } = createInMemoryHarness();

    await service.verifyPurchase({
      userId: 'u_owner',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:active:30',
      idempotencyKey: 'k_owner',
      now,
    });

    try {
      await service.verifyPurchase({
        userId: 'u_other',
        subType: 'user',
        store: 'google',
        productId: 'pro_monthly',
        purchaseToken: 'fake:active:30',
        idempotencyKey: 'k_other',
        now,
      });
      fail('Expected SUBSCRIPTION_OWNED_BY_OTHER');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.SUBSCRIPTION_OWNED_BY_OTHER);
      expect((err as AppException).getStatus()).toBe(409);
    }

    expect(subscriptions).toHaveLength(1);
    expect(userPremium.has('u_other')).toBe(false);
    expect(outbox).toHaveLength(1);
  });

  it('rejects guests, invalid fake tokens, and handles idempotency replay and conflict', async () => {
    const { service, receipts } = createInMemoryHarness();

    await expect(
      service.verifyPurchase({
        userId: 'g_1',
        subType: 'guest',
        store: 'google',
        productId: 'pro_monthly',
        purchaseToken: 'fake:active:30',
        idempotencyKey: 'k_g1',
        now,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });

    await expect(
      service.verifyPurchase({
        userId: 'u_1',
        subType: 'user',
        store: 'google',
        productId: 'pro_monthly',
        purchaseToken: 'fake:bad:nope',
        idempotencyKey: 'k_bad',
        now,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.RECEIPT_INVALID });

    await expect(
      service.verifyPurchase({
        userId: 'u_1',
        subType: 'user',
        store: 'google',
        productId: 'pro_monthly',
        purchaseToken: 'fake:active:30',
        idempotencyKey: '',
        now,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_REQUIRED });

    const ok = await service.verifyPurchase({
      userId: 'u_1',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:active:30',
      idempotencyKey: 'k_idem',
      now,
    });
    const replay = await service.verifyPurchase({
      userId: 'u_1',
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: 'fake:active:30',
      idempotencyKey: 'k_idem',
      now,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.subscription.id).toBe(ok.subscription.id);
    expect(receipts).toHaveLength(1);

    await expect(
      service.verifyPurchase({
        userId: 'u_1',
        subType: 'user',
        store: 'google',
        productId: 'pro_yearly',
        purchaseToken: 'fake:active:30',
        idempotencyKey: 'k_idem',
        now,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });
  });

  it.each<[SubscriptionStatus, number, boolean]>([
    ['active', 10, true],
    ['grace', 10, true],
    ['expired', -1, false],
    ['cancelled', 10, false],
    ['refunded', 10, false],
  ])('persists status=%s days=%d -> premium=%s', async (status, days, expectedPremium) => {
    const { service } = createInMemoryHarness();
    const res = await service.verifyPurchase({
      userId: `u_${status}`,
      subType: 'user',
      store: 'google',
      productId: 'pro_monthly',
      purchaseToken: `fake:${status}:${days}`,
      idempotencyKey: `k_${status}`,
      now,
    });
    expect(res.premium).toBe(expectedPremium);
  });
});
