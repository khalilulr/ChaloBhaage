import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import {
  generateEventId,
  generateLedgerId,
  generateStatusHistoryId,
} from '../../common/ids/generate-id';
import { computeRequestFingerprint, decideApiIdempotency } from '../../domain';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { PrismaService } from '../../prisma/prisma.service';

export type OwnerType = 'guest' | 'user';

export type CreditReason =
  | 'run_verified'
  | 'walk_verified'
  | 'treadmill_verified'
  | 'level_clear'
  | 'refund'
  | 'adjustment'
  | 'merge_transfer';

export type DebitReason =
  'level_skip' | 'streak_freeze' | 'shop_purchase' | 'adjustment' | 'merge_transfer';

export type LedgerReason = CreditReason | DebitReason;

export interface LedgerEntryRecord {
  id: string;
  owner_id: string;
  owner_type: OwnerType;
  delta: number;
  reason: string;
  ref_id: string | null;
  idempotency_key: string;
  meta: Record<string, unknown>;
  created_at: Date;
}

export interface CreditInput {
  owner_id: string;
  owner_type: OwnerType;
  amount: number;
  reason: CreditReason;
  ref_id?: string | null;
  idempotency_key: string;
  meta?: Record<string, unknown>;
  trace_id?: string;
  fingerprint_override?: string;
}

export interface DebitInput {
  owner_id: string;
  owner_type: OwnerType;
  amount: number;
  reason: DebitReason;
  ref_id?: string | null;
  idempotency_key: string;
  meta?: Record<string, unknown>;
  trace_id?: string;
  internal?: boolean;
  fingerprint_override?: string;
}

export interface RefundInput {
  owner_id: string;
  owner_type: OwnerType;
  ref_id: string;
  idempotency_key: string;
  amount?: number;
  note?: string;
  trace_id?: string;
}

export interface LedgerMutationResult {
  ledger: LedgerEntryRecord;
  balance: number;
  balance_before?: number;
  replayed: boolean;
}

interface RawLedgerRow {
  id: string;
  owner_id: string;
  owner_type: string;
  delta: number;
  reason: string;
  ref_id: string | null;
  idempotency_key: string;
  meta: Prisma.JsonValue;
  created_at: Date;
}

export class ConcurrentIdempotencySignal extends Error {
  constructor(
    public readonly idempotencyKey: string,
    public readonly incomingFingerprint: string,
  ) {
    super(`Concurrent duplicate idempotency_key: ${idempotencyKey}`);
    this.name = 'ConcurrentIdempotencySignal';
  }
}

function asMetaObject(meta: Prisma.JsonValue): Record<string, unknown> {
  if (meta !== null && typeof meta === 'object' && !Array.isArray(meta)) {
    return meta as Record<string, unknown>;
  }
  return {};
}

function toLedgerRecord(row: RawLedgerRow): LedgerEntryRecord {
  return {
    id: row.id,
    owner_id: row.owner_id,
    owner_type: row.owner_type as OwnerType,
    delta: row.delta,
    reason: row.reason,
    ref_id: row.ref_id,
    idempotency_key: row.idempotency_key,
    meta: asMetaObject(row.meta),
    created_at: row.created_at,
  };
}

@Injectable()
export class LedgerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
  ) {}

  async getBalance(ownerId: string, tx?: Prisma.TransactionClient): Promise<number> {
    const client = tx ?? this.prisma;
    const row = await client.balance.findUnique({
      where: { owner_id: ownerId },
      select: { balance: true },
    });
    return row?.balance ?? 0;
  }

  async credit(input: CreditInput): Promise<LedgerMutationResult> {
    const fingerprint = this.computeCreditFingerprint(input);
    const trimmedKey = this.requireIdempotencyKey(input.idempotency_key);
    try {
      return await this.txHelper.runInTransaction((tx) =>
        this.creditInTx(tx, { ...input, idempotency_key: trimmedKey }, fingerprint),
      );
    } catch (err) {
      if (err instanceof ConcurrentIdempotencySignal) {
        return this.resolveCommittedIdempotency(err.idempotencyKey, err.incomingFingerprint);
      }
      throw err;
    }
  }

  async debit(input: DebitInput): Promise<LedgerMutationResult> {
    const fingerprint = this.computeDebitFingerprint(input);
    const trimmedKey = this.requireIdempotencyKey(input.idempotency_key);
    try {
      return await this.txHelper.runInTransaction((tx) =>
        this.debitInTx(tx, { ...input, idempotency_key: trimmedKey }, fingerprint),
      );
    } catch (err) {
      if (err instanceof ConcurrentIdempotencySignal) {
        return this.resolveCommittedIdempotency(err.idempotencyKey, err.incomingFingerprint);
      }
      throw err;
    }
  }

  async refund(input: RefundInput): Promise<LedgerMutationResult> {
    const trimmedKey = this.requireIdempotencyKey(input.idempotency_key);
    const refId = input.ref_id?.trim() ?? '';
    if (refId.length === 0) {
      throw AppException.refundNotAllowed('Refund reference id is required.');
    }

    const fingerprint = computeRequestFingerprint({
      op: 'refund',
      owner_id: input.owner_id,
      owner_type: input.owner_type,
      ref_id: refId,
      amount: input.amount ?? null,
    });

    try {
      return await this.txHelper.runInTransaction(async (tx) => {
        const existingByKey = await tx.ledger.findUnique({
          where: { idempotency_key: trimmedKey },
        });
        if (existingByKey) {
          return this.resolveExistingRow(tx, toLedgerRecord(existingByKey), fingerprint);
        }

        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`refund:${input.owner_id}:${refId}`}))`;

        const originalDebits = await tx.$queryRaw<RawLedgerRow[]>`
          SELECT "id", "owner_id", "owner_type", "delta", "reason", "ref_id", "idempotency_key", "meta", "created_at"
          FROM "ledger"
          WHERE "owner_id" = ${input.owner_id}
            AND "delta" < 0
            AND ("id" = ${refId} OR "ref_id" = ${refId})
          ORDER BY "created_at" ASC
          LIMIT 1
        `;

        if (originalDebits.length === 0) {
          throw AppException.refundNotAllowed('Original debit not found for refund reference.');
        }

        const originalDebit = originalDebits[0];
        const originalAbs = Math.abs(originalDebit.delta);
        const refundAmount = input.amount ?? originalAbs;
        if (!Number.isInteger(refundAmount) || refundAmount <= 0 || refundAmount > originalAbs) {
          throw AppException.refundNotAllowed(
            'Refund amount must be a positive integer not exceeding the original debit.',
          );
        }

        const existingRefunds = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "ledger"
          WHERE "owner_id" = ${input.owner_id}
            AND "reason" = 'refund'
            AND ("ref_id" = ${refId} OR "ref_id" = ${originalDebit.id})
          LIMIT 1
        `;
        if (existingRefunds.length > 0) {
          throw AppException.refundNotAllowed('Reference has already been refunded.');
        }

        return this.creditInTx(
          tx,
          {
            owner_id: input.owner_id,
            owner_type: input.owner_type,
            amount: refundAmount,
            reason: 'refund',
            ref_id: refId,
            idempotency_key: trimmedKey,
            meta: {
              ...(input.note ? { note: input.note } : {}),
              original_ledger_id: originalDebit.id,
            },
            trace_id: input.trace_id,
          },
          fingerprint,
        );
      });
    } catch (err) {
      if (err instanceof ConcurrentIdempotencySignal) {
        return this.resolveCommittedIdempotency(err.idempotencyKey, err.incomingFingerprint);
      }
      throw err;
    }
  }

  async creditInTx(
    tx: Prisma.TransactionClient,
    input: CreditInput,
    fingerprintOverride?: string,
  ): Promise<LedgerMutationResult> {
    const trimmedKey = this.requireIdempotencyKey(input.idempotency_key);
    if (!Number.isInteger(input.amount) || input.amount <= 0) {
      throw AppException.validationFailed('Credit amount must be a positive integer.');
    }

    const fingerprint = fingerprintOverride ?? this.computeCreditFingerprint(input);
    const existing = await tx.ledger.findUnique({ where: { idempotency_key: trimmedKey } });
    if (existing) {
      return this.resolveExistingRow(tx, toLedgerRecord(existing), fingerprint);
    }

    const upsertedBalances = await tx.$queryRaw<Array<{ balance: number }>>`
      INSERT INTO "balances" ("owner_id", "balance", "updated_at")
      VALUES (${input.owner_id}, ${input.amount}, now())
      ON CONFLICT ("owner_id")
      DO UPDATE SET
        "balance" = "balances"."balance" + EXCLUDED."balance",
        "updated_at" = now()
      RETURNING "balance"
    `;
    const newBalance = upsertedBalances[0].balance;
    const balanceBefore = newBalance - input.amount;

    const ledgerId = generateLedgerId();
    const metaJson = JSON.stringify({
      ...(input.meta ?? {}),
      _fingerprint: fingerprint,
      _balance_before: balanceBefore,
      _balance_after: newBalance,
    });

    const inserted = await tx.$queryRaw<RawLedgerRow[]>`
      INSERT INTO "ledger" ("id", "owner_id", "owner_type", "delta", "reason", "ref_id", "idempotency_key", "meta")
      VALUES (${ledgerId}, ${input.owner_id}, ${input.owner_type}, ${input.amount}, ${input.reason}, ${input.ref_id ?? null}, ${trimmedKey}, ${metaJson}::jsonb)
      ON CONFLICT ("idempotency_key") DO NOTHING
      RETURNING "id", "owner_id", "owner_type", "delta", "reason", "ref_id", "idempotency_key", "meta", "created_at"
    `;

    if (inserted.length === 0) {
      throw new ConcurrentIdempotencySignal(trimmedKey, fingerprint);
    }

    const ledgerRecord = toLedgerRecord(inserted[0]);
    await this.enqueueBalanceEvent(tx, 'coins.credited', {
      user_id: input.owner_id,
      owner_type: input.owner_type,
      amount: input.amount,
      reason: input.reason,
      ref_id: input.ref_id ?? null,
      ledger_id: ledgerRecord.id,
      balance: newBalance,
      trace_id: input.trace_id,
    });

    return {
      ledger: ledgerRecord,
      balance: newBalance,
      balance_before: balanceBefore,
      replayed: false,
    };
  }

  async debitInTx(
    tx: Prisma.TransactionClient,
    input: DebitInput,
    fingerprintOverride?: string,
  ): Promise<LedgerMutationResult> {
    const trimmedKey = this.requireIdempotencyKey(input.idempotency_key);
    if (!Number.isInteger(input.amount) || input.amount <= 0) {
      throw AppException.validationFailed('Debit amount must be a positive integer.');
    }

    const fingerprint = fingerprintOverride ?? this.computeDebitFingerprint(input);
    const existing = await tx.ledger.findUnique({ where: { idempotency_key: trimmedKey } });
    if (existing) {
      return this.resolveExistingRow(tx, toLedgerRecord(existing), fingerprint);
    }

    // Ensure wallet balance row exists and acquire row-level FOR UPDATE lock to serialize debits
    await tx.$executeRaw`
      INSERT INTO "balances" ("owner_id", "balance", "updated_at")
      VALUES (${input.owner_id}, 0, now())
      ON CONFLICT ("owner_id") DO NOTHING
    `;

    const lockedRows = await tx.$queryRaw<Array<{ balance: number }>>`
      SELECT "balance"
      FROM "balances"
      WHERE "owner_id" = ${input.owner_id}
      FOR UPDATE
    `;

    // Re-check idempotency_key in case a concurrent identical debit committed before lock acquisition
    const raced = await tx.ledger.findUnique({ where: { idempotency_key: trimmedKey } });
    if (raced) {
      return this.resolveExistingRow(tx, toLedgerRecord(raced), fingerprint);
    }

    const currentBalance = lockedRows[0]?.balance ?? 0;
    if (currentBalance < input.amount) {
      throw AppException.insufficientCoins(Boolean(input.internal), {
        shortfall: input.amount - currentBalance,
        available: currentBalance,
        required: input.amount,
      });
    }

    const updatedBalances = await tx.$queryRaw<Array<{ balance: number }>>`
      UPDATE "balances"
      SET "balance" = "balance" - ${input.amount}, "updated_at" = now()
      WHERE "owner_id" = ${input.owner_id} AND "balance" >= ${input.amount}
      RETURNING "balance"
    `;

    if (updatedBalances.length === 0) {
      throw AppException.insufficientCoins(Boolean(input.internal), {
        shortfall: input.amount - currentBalance,
        available: currentBalance,
        required: input.amount,
      });
    }

    const newBalance = updatedBalances[0].balance;
    const balanceBefore = currentBalance;
    const ledgerId = generateLedgerId();
    const metaJson = JSON.stringify({
      ...(input.meta ?? {}),
      _fingerprint: fingerprint,
      _balance_before: balanceBefore,
      _balance_after: newBalance,
    });

    const inserted = await tx.$queryRaw<RawLedgerRow[]>`
      INSERT INTO "ledger" ("id", "owner_id", "owner_type", "delta", "reason", "ref_id", "idempotency_key", "meta")
      VALUES (${ledgerId}, ${input.owner_id}, ${input.owner_type}, ${-input.amount}, ${input.reason}, ${input.ref_id ?? null}, ${trimmedKey}, ${metaJson}::jsonb)
      ON CONFLICT ("idempotency_key") DO NOTHING
      RETURNING "id", "owner_id", "owner_type", "delta", "reason", "ref_id", "idempotency_key", "meta", "created_at"
    `;

    if (inserted.length === 0) {
      throw new ConcurrentIdempotencySignal(trimmedKey, fingerprint);
    }

    const ledgerRecord = toLedgerRecord(inserted[0]);
    await this.enqueueBalanceEvent(tx, 'coins.debited', {
      user_id: input.owner_id,
      owner_type: input.owner_type,
      amount: input.amount,
      reason: input.reason,
      ref_id: input.ref_id ?? null,
      ledger_id: ledgerRecord.id,
      balance: newBalance,
      trace_id: input.trace_id,
    });

    return {
      ledger: ledgerRecord,
      balance: newBalance,
      balance_before: balanceBefore,
      replayed: false,
    };
  }

  /**
   * Records a flagged activity reward in the ledger with initial status 'held'
   * without touching the spendable balance. Idempotent by idempotency_key.
   */
  async createHeldEntryInTx(
    tx: Prisma.TransactionClient,
    input: {
      owner_id: string;
      owner_type: OwnerType;
      amount: number;
      reason: CreditReason;
      ref_id: string;
      idempotency_key: string;
      meta?: Record<string, unknown>;
      status_reason?: string;
    },
  ): Promise<{ ledger_id: string }> {
    const trimmedKey = this.requireIdempotencyKey(input.idempotency_key);
    if (!Number.isInteger(input.amount) || input.amount <= 0) {
      throw AppException.validationFailed('Held ledger amount must be a positive integer.');
    }

    const existing = await tx.ledger.findUnique({
      where: { idempotency_key: trimmedKey },
      select: { id: true },
    });

    let ledgerId: string;
    if (existing) {
      ledgerId = existing.id;
    } else {
      ledgerId = generateLedgerId();
      const metaJson = JSON.stringify({
        ...(input.meta ?? {}),
        _held: true,
      });
      const inserted = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO "ledger" ("id", "owner_id", "owner_type", "delta", "reason", "ref_id", "idempotency_key", "meta")
        VALUES (${ledgerId}, ${input.owner_id}, ${input.owner_type}, ${input.amount}, ${input.reason}, ${input.ref_id}, ${trimmedKey}, ${metaJson}::jsonb)
        ON CONFLICT ("idempotency_key") DO NOTHING
        RETURNING "id"
      `;
      if (inserted.length === 0) {
        const raced = await tx.ledger.findUniqueOrThrow({
          where: { idempotency_key: trimmedKey },
          select: { id: true },
        });
        ledgerId = raced.id;
      }
    }

    const existingStatus = await tx.ledgerStatusHistory.findFirst({
      where: { ledger_id: ledgerId },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { status: true },
    });
    if (!existingStatus) {
      await this.appendStatusHistoryInTx(
        tx,
        ledgerId,
        'held',
        input.status_reason ?? 'activity_flagged',
      );
    }

    return { ledger_id: ledgerId };
  }

  /**
   * Transitions a held ledger entry to 'released', credits the spendable balance,
   * and emits coins.credited. Idempotent across repeated calls.
   */
  async releaseHeldEntryInTx(
    tx: Prisma.TransactionClient,
    input: {
      ledger_id: string;
      owner_id: string;
      owner_type: OwnerType;
      amount: number;
      reason: string;
      ref_id: string;
      resolution: string;
      trace_id?: string;
    },
  ): Promise<{ balance: number; replayed: boolean }> {
    const latest = await tx.ledgerStatusHistory.findFirst({
      where: { ledger_id: input.ledger_id },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { status: true },
    });
    if (latest?.status === 'released') {
      const balance = await this.getBalance(input.owner_id, tx);
      return { balance, replayed: true };
    }

    let newBalance = await this.getBalance(input.owner_id, tx);
    if (input.amount > 0) {
      const upsertedBalances = await tx.$queryRaw<Array<{ balance: number }>>`
        INSERT INTO "balances" ("owner_id", "balance", "updated_at")
        VALUES (${input.owner_id}, ${input.amount}, now())
        ON CONFLICT ("owner_id")
        DO UPDATE SET
          "balance" = "balances"."balance" + EXCLUDED."balance",
          "updated_at" = now()
        RETURNING "balance"
      `;
      newBalance = upsertedBalances[0].balance;

      await this.enqueueBalanceEvent(tx, 'coins.credited', {
        user_id: input.owner_id,
        owner_type: input.owner_type,
        amount: input.amount,
        reason: input.reason,
        ref_id: input.ref_id,
        ledger_id: input.ledger_id,
        balance: newBalance,
        trace_id: input.trace_id,
      });
    }

    await this.appendStatusHistoryInTx(tx, input.ledger_id, 'released', input.resolution);
    return { balance: newBalance, replayed: false };
  }

  /**
   * Appends 'reversed' to an existing held ledger entry without altering spendable balance.
   * Idempotent across repeated calls.
   */
  async reverseHeldEntryInTx(
    tx: Prisma.TransactionClient,
    input: { ledger_id: string; resolution: string },
  ): Promise<void> {
    const latest = await tx.ledgerStatusHistory.findFirst({
      where: { ledger_id: input.ledger_id },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { status: true },
    });
    if (latest?.status === 'reversed') {
      return;
    }
    await this.appendStatusHistoryInTx(tx, input.ledger_id, 'reversed', input.resolution);
  }

  async appendStatusHistoryInTx(
    tx: Prisma.TransactionClient,
    ledgerId: string,
    status: 'held' | 'released' | 'completed' | 'reversed',
    reason?: string | null,
  ): Promise<void> {
    await tx.ledgerStatusHistory.create({
      data: {
        id: generateStatusHistoryId(),
        ledger_id: ledgerId,
        status,
        reason: reason ?? null,
      },
    });
  }

  async resolveCommittedIdempotency(
    idempotencyKey: string,
    incomingFingerprint: string,
  ): Promise<LedgerMutationResult> {
    const existing = await this.prisma.ledger.findUnique({
      where: { idempotency_key: idempotencyKey },
    });
    if (!existing) {
      throw AppException.idempotencyConflict();
    }
    return this.resolveExistingRow(this.prisma, toLedgerRecord(existing), incomingFingerprint);
  }

  private async resolveExistingRow(
    client: Prisma.TransactionClient | PrismaService,
    existing: LedgerEntryRecord,
    incomingFingerprint: string,
  ): Promise<LedgerMutationResult> {
    const existingFingerprint =
      typeof existing.meta._fingerprint === 'string' ? existing.meta._fingerprint : '';

    const decision = decideApiIdempotency({
      idempotency_key: existing.idempotency_key,
      incoming_fingerprint: incomingFingerprint,
      existing_record: {
        fingerprint: existingFingerprint,
        response: existing,
      },
    });

    if (decision.action === 'conflict') {
      throw AppException.idempotencyConflict();
    }
    if (decision.action === 'reject') {
      throw AppException.idempotencyKeyRequired();
    }

    const recordedBalance =
      typeof existing.meta._balance_after === 'number'
        ? existing.meta._balance_after
        : await this.getBalance(
            existing.owner_id,
            client === this.prisma ? undefined : (client as Prisma.TransactionClient),
          );

    const recordedBalanceBefore =
      typeof existing.meta._balance_before === 'number'
        ? existing.meta._balance_before
        : recordedBalance - existing.delta;

    return {
      ledger: existing,
      balance: recordedBalance,
      balance_before: recordedBalanceBefore,
      replayed: true,
    };
  }

  private requireIdempotencyKey(key: string | null | undefined): string {
    const trimmed = typeof key === 'string' ? key.trim() : '';
    if (trimmed.length === 0) {
      throw AppException.idempotencyKeyRequired();
    }
    return trimmed;
  }

  private computeCreditFingerprint(input: CreditInput): string {
    if (input.fingerprint_override) {
      return input.fingerprint_override;
    }
    return computeRequestFingerprint({
      op: 'credit',
      owner_id: input.owner_id,
      owner_type: input.owner_type,
      amount: input.amount,
      reason: input.reason,
      ref_id: input.ref_id ?? null,
    });
  }

  private computeDebitFingerprint(input: DebitInput): string {
    if (input.fingerprint_override) {
      return input.fingerprint_override;
    }
    return computeRequestFingerprint({
      op: 'debit',
      owner_id: input.owner_id,
      owner_type: input.owner_type,
      amount: input.amount,
      reason: input.reason,
      ref_id: input.ref_id ?? null,
    });
  }

  private async enqueueBalanceEvent(
    tx: Prisma.TransactionClient,
    type: 'coins.credited' | 'coins.debited',
    data: {
      user_id: string;
      owner_type: OwnerType;
      amount: number;
      reason: string;
      ref_id: string | null;
      ledger_id: string;
      balance: number;
      trace_id?: string;
    },
  ): Promise<void> {
    const eventId = generateEventId();
    const envelope = {
      event_id: eventId,
      type,
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'wallet-service',
      trace_id: data.trace_id ?? eventId,
      payload: {
        user_id: data.user_id,
        owner_type: data.owner_type,
        amount: data.amount,
        reason: data.reason,
        ref_id: data.ref_id,
        ledger_id: data.ledger_id,
        balance: data.balance,
      },
    };
    await tx.outbox.create({
      data: {
        id: eventId,
        topic: type,
        payload: envelope as Prisma.InputJsonValue,
      },
    });
  }
}
