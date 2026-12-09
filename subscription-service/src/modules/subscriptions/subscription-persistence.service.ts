import { Injectable } from '@nestjs/common';
import { Prisma, Subscription } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import {
  generateEventId,
  generateReceiptId,
  generateSubscriptionId,
} from '../../common/ids/generate-id';
import {
  computeRequestFingerprint,
  decideApiIdempotency,
  PurchaseStore,
  recomputePremium,
  shouldEmitPremiumChanged,
  SubscriptionStatus,
  SubscriptionStore,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { StoreVerifierResolver } from '../verifiers/store-verifier.resolver';

export interface VerifyPurchaseInput {
  userId: string;
  subType: 'guest' | 'user';
  store: PurchaseStore;
  productId: string;
  purchaseToken: string;
  idempotencyKey?: string | null;
  traceId?: string;
  now?: Date;
}

export interface UpsertSubscriptionData {
  userId: string;
  store: SubscriptionStore;
  productId: string;
  originalTxnId: string;
  status: SubscriptionStatus;
  currentPeriodEnd: Date;
  autoRenew: boolean;
  rawReceipt: Record<string, unknown>;
  traceId?: string;
  now?: Date;
}

export interface RecomputeOutcome {
  premium: boolean;
  premium_until: Date | null;
  event_emitted: boolean;
}

export interface SubscriptionDto {
  id: string;
  user_id: string;
  store: SubscriptionStore;
  product_id: string;
  original_txn_id: string;
  status: SubscriptionStatus;
  current_period_end: string;
  auto_renew: boolean;
}

export interface VerifyPurchaseResult {
  subscription: SubscriptionDto;
  premium: boolean;
  premium_until: string | null;
  replayed: boolean;
}

export function toSubscriptionDto(sub: Subscription): SubscriptionDto {
  return {
    id: sub.id,
    user_id: sub.user_id,
    store: sub.store as SubscriptionStore,
    product_id: sub.product_id,
    original_txn_id: sub.original_txn_id,
    status: sub.status as SubscriptionStatus,
    current_period_end: sub.current_period_end.toISOString(),
    auto_renew: sub.auto_renew,
  };
}

@Injectable()
export class SubscriptionPersistenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly verifierResolver: StoreVerifierResolver,
  ) {}

  async verifyPurchase(input: VerifyPurchaseInput): Promise<VerifyPurchaseResult> {
    if (input.subType === 'guest') {
      throw AppException.accountRequired('Guests cannot subscribe.');
    }

    const fingerprint = computeRequestFingerprint({
      op: 'verify',
      user_id: input.userId,
      store: input.store,
      product_id: input.productId,
      purchase_token: input.purchaseToken,
    });

    const trimmedKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (trimmedKey.length === 0) {
      throw AppException.idempotencyKeyRequired();
    }

    const scopedKey = `verify:${input.userId}:${trimmedKey}`;
    const existingPre = await this.prisma.idempotencyKey.findUnique({
      where: { idempotency_key: scopedKey },
    });

    const preDecision = decideApiIdempotency<VerifyPurchaseResult>({
      idempotency_key: trimmedKey,
      incoming_fingerprint: fingerprint,
      existing_record: existingPre
        ? {
            fingerprint: existingPre.fingerprint,
            response: existingPre.response as unknown as VerifyPurchaseResult,
          }
        : null,
    });

    if (preDecision.action === 'replay') {
      return { ...preDecision.response, replayed: true };
    }
    if (preDecision.action === 'conflict') {
      throw AppException.idempotencyConflict();
    }
    if (preDecision.action === 'reject') {
      throw AppException.idempotencyKeyRequired();
    }

    const verifier = this.verifierResolver.resolve(input.store);
    const verified = await verifier.verify({
      store: input.store,
      product_id: input.productId,
      purchase_token: input.purchaseToken,
      now: input.now,
    });

    return this.txHelper.runInTransaction(async (tx) => {
      const existingInTx = await tx.idempotencyKey.findUnique({
        where: { idempotency_key: scopedKey },
      });
      if (existingInTx) {
        if (existingInTx.fingerprint !== fingerprint) {
          throw AppException.idempotencyConflict();
        }
        return {
          ...(existingInTx.response as unknown as VerifyPurchaseResult),
          replayed: true,
        };
      }

      const persisted = await this.upsertSubscriptionAndRecomputeInTx(tx, {
        userId: input.userId,
        store: verified.store,
        productId: verified.product_id,
        originalTxnId: verified.original_txn_id,
        status: verified.status,
        currentPeriodEnd: verified.current_period_end,
        autoRenew: verified.auto_renew,
        rawReceipt: verified.raw,
        traceId: input.traceId,
        now: input.now,
      });

      const response: VerifyPurchaseResult = {
        subscription: toSubscriptionDto(persisted.subscription),
        premium: persisted.recompute.premium,
        premium_until: persisted.recompute.premium_until
          ? persisted.recompute.premium_until.toISOString()
          : null,
        replayed: false,
      };

      const insertedKey = await tx.$executeRaw`
        INSERT INTO "idempotency_keys" ("idempotency_key", "user_id", "fingerprint", "response")
        VALUES (${scopedKey}, ${input.userId}, ${fingerprint}, ${JSON.stringify(response)}::jsonb)
        ON CONFLICT ("idempotency_key") DO NOTHING
      `;

      if (Number(insertedKey) === 0) {
        const winner = await tx.idempotencyKey.findUniqueOrThrow({
          where: { idempotency_key: scopedKey },
        });
        if (winner.fingerprint !== fingerprint) {
          throw AppException.idempotencyConflict();
        }
        return {
          ...(winner.response as unknown as VerifyPurchaseResult),
          replayed: true,
        };
      }

      return response;
    });
  }

  async upsertSubscriptionAndRecomputeInTx(
    tx: Prisma.TransactionClient,
    data: UpsertSubscriptionData,
  ): Promise<{ subscription: Subscription; recompute: RecomputeOutcome }> {
    const now = data.now ?? new Date();

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sub_txn:${data.originalTxnId}`}))`;

    const existing = await tx.subscription.findUnique({
      where: { original_txn_id: data.originalTxnId },
    });
    if (existing && existing.user_id !== data.userId) {
      throw new AppException(
        ErrorCode.SUBSCRIPTION_OWNED_BY_OTHER,
        'Store transaction belongs to another user.',
      );
    }

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sub_user:${data.userId}`}))`;

    const subscription = existing
      ? await tx.subscription.update({
          where: { id: existing.id },
          data: {
            product_id: data.productId,
            status: data.status,
            current_period_end: data.currentPeriodEnd,
            auto_renew: data.autoRenew,
            updated_at: now,
          },
        })
      : await tx.subscription.create({
          data: {
            id: generateSubscriptionId(),
            user_id: data.userId,
            store: data.store,
            product_id: data.productId,
            original_txn_id: data.originalTxnId,
            status: data.status,
            current_period_end: data.currentPeriodEnd,
            auto_renew: data.autoRenew,
            created_at: now,
            updated_at: now,
          },
        });

    await tx.receipt.create({
      data: {
        id: generateReceiptId(),
        subscription_id: subscription.id,
        user_id: data.userId,
        store: data.store,
        product_id: data.productId,
        original_txn_id: data.originalTxnId,
        raw: data.rawReceipt as Prisma.InputJsonValue,
        created_at: now,
      },
    });

    const recompute = await this.recomputeUserPremiumInTx(tx, data.userId, {
      now,
      traceId: data.traceId,
    });

    return { subscription, recompute };
  }

  async recomputeUserPremiumInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    options?: { now?: Date; traceId?: string },
  ): Promise<RecomputeOutcome> {
    const now = options?.now ?? new Date();
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sub_user:${userId}`}))`;

    const subscriptions = await tx.subscription.findMany({
      where: { user_id: userId },
      select: { status: true, current_period_end: true },
    });

    const next = recomputePremium(
      subscriptions.map((s) => ({
        status: s.status as SubscriptionStatus,
        current_period_end: s.current_period_end,
      })),
      now,
    );

    const previous = await tx.userPremium.findUnique({
      where: { user_id: userId },
    });

    await tx.userPremium.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        premium: next.premium,
        premium_until: next.premium_until,
        updated_at: now,
      },
      update: {
        premium: next.premium,
        premium_until: next.premium_until,
        updated_at: now,
      },
    });

    const emit = shouldEmitPremiumChanged(previous?.premium ?? null, next.premium);
    if (emit) {
      const eventId = generateEventId();
      const envelope = {
        event_id: eventId,
        type: 'premium.changed',
        version: 1,
        occurred_at: now.toISOString(),
        producer: 'subscription-service',
        trace_id: options?.traceId ?? eventId,
        payload: {
          user_id: userId,
          premium: next.premium,
          premium_until: next.premium_until ? next.premium_until.toISOString() : null,
        },
      };

      await tx.outbox.create({
        data: {
          id: eventId,
          topic: 'premium.changed',
          payload: envelope as Prisma.InputJsonValue,
          created_at: now,
        },
      });
    }

    return {
      premium: next.premium,
      premium_until: next.premium_until,
      event_emitted: emit,
    };
  }
}
