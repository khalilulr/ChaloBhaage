import { Inject, Injectable } from '@nestjs/common';
import { Prisma, Purchase } from '@prisma/client';
import {
  SHOP_CONFIG_PROVIDER,
  ShopConfigProvider,
} from '../../common/config/wallet-config.provider';
import { AppException } from '../../common/errors/app.exception';
import { generateEventId, generatePurchaseId } from '../../common/ids/generate-id';
import {
  buildLedgerIdempotencyKey,
  computeRequestFingerprint,
  decideApiIdempotency,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ConcurrentIdempotencySignal, LedgerService, OwnerType } from '../ledger/ledger.service';

export interface PurchaseInput {
  owner_id: string;
  owner_type: OwnerType;
  item_id: string;
  idempotency_key: string;
  trace_id?: string;
}

export interface PurchaseResult {
  purchase: Purchase;
  balance: number;
  replayed: boolean;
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

@Injectable()
export class ShopService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly ledgerService: LedgerService,
    @Inject(SHOP_CONFIG_PROVIDER) private readonly shopConfigProvider: ShopConfigProvider,
  ) {}

  async purchase(input: PurchaseInput): Promise<PurchaseResult> {
    if (input.owner_type !== 'user') {
      throw AppException.accountRequired('Shop purchases require a registered user account.');
    }

    const trimmedKey =
      typeof input.idempotency_key === 'string' ? input.idempotency_key.trim() : '';
    if (trimmedKey.length === 0) {
      throw AppException.idempotencyKeyRequired();
    }

    const item = this.shopConfigProvider.getConfig().items.find((i) => i.id === input.item_id);
    if (!item) {
      throw AppException.itemNotFound();
    }

    const scopedKey = buildLedgerIdempotencyKey({
      kind: 'api',
      owner_id: input.owner_id,
      key: trimmedKey,
    });
    const fingerprint = computeRequestFingerprint({
      op: 'shop_purchase',
      owner_id: input.owner_id,
      item_id: item.id,
      price: item.price,
    });

    try {
      return await this.txHelper.runInTransaction(async (tx) => {
        const existingPurchase = await tx.purchase.findUnique({
          where: { idempotency_key: scopedKey },
        });
        if (existingPurchase) {
          return this.resolveExistingPurchase(tx, existingPurchase, scopedKey, fingerprint);
        }

        if (item.type !== 'streak_freeze') {
          const alreadyOwned = await tx.purchase.findFirst({
            where: { owner_id: input.owner_id, item_id: item.id },
          });
          if (alreadyOwned) {
            throw AppException.itemAlreadyOwned();
          }
        }

        const purchaseId = generatePurchaseId();
        const reason = item.type === 'streak_freeze' ? 'streak_freeze' : 'shop_purchase';

        const debitResult = await this.ledgerService.debitInTx(
          tx,
          {
            owner_id: input.owner_id,
            owner_type: input.owner_type,
            amount: item.price,
            reason,
            ref_id: purchaseId,
            idempotency_key: scopedKey,
            meta: { item_id: item.id, item_type: item.type },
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
            return this.resolveExistingPurchase(tx, racedPurchase, scopedKey, fingerprint);
          }
        }

        const purchase = await tx.purchase.create({
          data: {
            id: purchaseId,
            owner_id: input.owner_id,
            item_id: item.id,
            item_type: item.type,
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

        return {
          purchase,
          balance: debitResult.balance,
          replayed: false,
        };
      });
    } catch (err) {
      if (err instanceof ConcurrentIdempotencySignal) {
        const existingPurchase = await this.prisma.purchase.findUnique({
          where: { idempotency_key: scopedKey },
        });
        if (existingPurchase) {
          return this.resolveExistingPurchase(
            this.prisma,
            existingPurchase,
            scopedKey,
            fingerprint,
          );
        }
        throw AppException.idempotencyConflict();
      }
      if (isUniqueConstraintError(err, 'purchases_owned_once')) {
        throw AppException.itemAlreadyOwned();
      }
      if (isUniqueConstraintError(err, 'purchases_idempotency_key_key')) {
        const existingPurchase = await this.prisma.purchase.findUnique({
          where: { idempotency_key: scopedKey },
        });
        if (existingPurchase) {
          return this.resolveExistingPurchase(
            this.prisma,
            existingPurchase,
            scopedKey,
            fingerprint,
          );
        }
        throw AppException.idempotencyConflict();
      }
      throw err;
    }
  }

  private async resolveExistingPurchase(
    client: Prisma.TransactionClient | PrismaService,
    existingPurchase: Purchase,
    scopedKey: string,
    incomingFingerprint: string,
  ): Promise<PurchaseResult> {
    const existingFingerprint = computeRequestFingerprint({
      op: 'shop_purchase',
      owner_id: existingPurchase.owner_id,
      item_id: existingPurchase.item_id,
      price: existingPurchase.price,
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

    const balance = await this.ledgerService.getBalance(
      existingPurchase.owner_id,
      client === this.prisma ? undefined : (client as Prisma.TransactionClient),
    );
    return {
      purchase: existingPurchase,
      balance,
      replayed: true,
    };
  }

  getCatalogue() {
    return this.shopConfigProvider.getConfig();
  }

  async listOwned(ownerId: string) {
    const purchases = await this.prisma.purchase.findMany({
      where: { owner_id: ownerId },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
    return purchases.map((p) => ({
      id: p.id,
      item_id: p.item_id,
      item_type: p.item_type,
      price: p.price,
      purchased_at: p.created_at.toISOString(),
    }));
  }
}
