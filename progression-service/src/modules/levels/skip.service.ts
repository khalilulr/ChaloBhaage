import { Injectable, Logger } from '@nestjs/common';
import { Prisma, Skip } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { generateEventId, generateSkipId } from '../../common/ids/generate-id';
import { validateSkipRequest } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from '../events/contract-validator.service';
import { AccessCacheService, VerificationUnavailableError } from './access-cache.service';
import { WalletClient } from './wallet.client';

export interface SkipLevelsResult {
  skip_id: string;
  from_level: number;
  to_level: number;
  levels: number[];
  cost: number;
  state: 'done';
  current_level: number;
  config_version: number;
  replayed: boolean;
}

export interface RecoveryBatchResult {
  checked: number;
  completed: number;
  failed: number;
  refunded: number;
  pending: number;
}

interface InFlightEntry {
  userId: string;
  fromLevel: number;
  toLevel: number;
  promise: Promise<SkipLevelsResult>;
}

function buildLevelRange(fromLevel: number, toLevel: number): number[] {
  const out: number[] = [];
  for (let lvl = fromLevel; lvl < toLevel; lvl++) {
    out.push(lvl);
  }
  return out;
}

@Injectable()
export class SkipService {
  private readonly logger = new Logger(SkipService.name);
  private readonly inFlightSkips = new Map<string, InFlightEntry>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
    private readonly configCache: ConfigCacheService,
    private readonly accessCache: AccessCacheService,
    private readonly walletClient: WalletClient,
    private readonly contracts: ContractValidatorService,
  ) {}

  async skipLevels(params: {
    userId: string;
    fromLevel: number;
    levels: number;
    idempotencyKey: string;
    traceId?: string;
  }): Promise<SkipLevelsResult> {
    const key = params.idempotencyKey.trim();
    if (!key) {
      throw AppException.idempotencyKeyRequired();
    }

    const toLevel = params.fromLevel + params.levels;
    const existingFlight = this.inFlightSkips.get(key);
    if (existingFlight) {
      if (
        existingFlight.userId !== params.userId ||
        existingFlight.fromLevel !== params.fromLevel ||
        existingFlight.toLevel !== toLevel
      ) {
        throw AppException.idempotencyConflict();
      }
      return existingFlight.promise;
    }

    const promise = this.executeSkip({
      userId: params.userId,
      fromLevel: params.fromLevel,
      levels: params.levels,
      idempotencyKey: key,
      traceId: params.traceId ?? '',
    }).finally(() => {
      this.inFlightSkips.delete(key);
    });

    this.inFlightSkips.set(key, {
      userId: params.userId,
      fromLevel: params.fromLevel,
      toLevel,
      promise,
    });

    return promise;
  }

  private async executeSkip(params: {
    userId: string;
    fromLevel: number;
    levels: number;
    idempotencyKey: string;
    traceId: string;
  }): Promise<SkipLevelsResult> {
    const existing = await this.prisma.skip.findUnique({
      where: { idempotency_key: params.idempotencyKey },
    });
    if (existing) {
      return this.resolveExistingSkip(existing, params.userId, params.fromLevel, params.levels);
    }

    let accessBlocked: boolean;
    try {
      const access = await this.accessCache.checkLevelAccess(params.userId);
      accessBlocked = access.blocked;
    } catch (err) {
      if (err instanceof VerificationUnavailableError) {
        throw AppException.serviceUnavailable(err.message);
      }
      throw err;
    }

    const snapshot = this.configCache.getSnapshot();

    let createdSkip: Skip | null = null;
    let replayRow: Skip | null = null;

    try {
      await this.txHelper.runInTransaction(async (tx) => {
        const txExisting = await tx.skip.findUnique({
          where: { idempotency_key: params.idempotencyKey },
        });
        if (txExisting) {
          replayRow = txExisting;
          return;
        }

        await tx.$executeRaw`
          INSERT INTO "user_levels" ("user_id", "current_level", "updated_at")
          VALUES (${params.userId}, 1, now())
          ON CONFLICT ("user_id") DO NOTHING
        `;

        const lockedRows = await tx.$queryRaw<Array<{ user_id: string; current_level: number }>>`
          SELECT "user_id", "current_level"
          FROM "user_levels"
          WHERE "user_id" = ${params.userId}
          FOR UPDATE
        `;
        const currentLevel = lockedRows[0]?.current_level ?? 1;

        const targetCheckLevels = buildLevelRange(
          params.fromLevel,
          params.fromLevel + params.levels,
        );
        const existingRecords = await tx.levelRecord.findMany({
          where: {
            user_id: params.userId,
            level_number: { in: targetCheckLevels },
          },
          select: { level_number: true },
        });

        const validation = validateSkipRequest({
          fromLevel: params.fromLevel,
          levels: params.levels,
          currentLevel,
          config: snapshot,
          isBlocked: accessBlocked,
          recordedLevels: new Set(existingRecords.map((r) => r.level_number)),
        });

        if (!validation.valid) {
          throw new AppException(validation.errorCode, validation.message);
        }

        createdSkip = await tx.skip.create({
          data: {
            id: generateSkipId(),
            user_id: params.userId,
            from_level: params.fromLevel,
            to_level: validation.toLevel,
            cost: validation.cost,
            state: 'pending',
            idempotency_key: params.idempotencyKey,
            config_version: snapshot.version,
          },
        });
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const raced = await this.prisma.skip.findUnique({
          where: { idempotency_key: params.idempotencyKey },
        });
        if (raced) {
          return this.resolveExistingSkip(raced, params.userId, params.fromLevel, params.levels);
        }
      }
      throw err;
    }

    if (replayRow) {
      return this.resolveExistingSkip(replayRow, params.userId, params.fromLevel, params.levels);
    }

    const skip = createdSkip!;

    if (skip.cost > 0) {
      const debitOutcome = await this.walletClient.debit({
        owner_id: skip.user_id,
        amount: skip.cost,
        ref_id: skip.id,
        idempotency_key: skip.idempotency_key,
        trace_id: params.traceId,
      });

      if (debitOutcome.outcome === 'insufficient_coins') {
        await this.prisma.skip.update({
          where: { id: skip.id },
          data: {
            state: 'failed',
            error_code: ErrorCode.INSUFFICIENT_COINS,
            updated_at: new Date(),
          },
        });
        throw AppException.insufficientCoins();
      }

      if (debitOutcome.outcome === 'rejected') {
        await this.prisma.skip.update({
          where: { id: skip.id },
          data: {
            state: 'failed',
            error_code: debitOutcome.code ?? ErrorCode.VALIDATION_FAILED,
            updated_at: new Date(),
          },
        });
        throw AppException.validationFailed(debitOutcome.message);
      }

      if (debitOutcome.outcome === 'unknown') {
        // Leave pending so recovery job resolves idempotently.
        throw AppException.serviceUnavailable(
          'Wallet service timed out or unavailable; skip left pending recovery.',
        );
      }

      await this.prisma.skip.update({
        where: { id: skip.id },
        data: {
          state: 'debited',
          wallet_ledger_id: debitOutcome.ledger_id,
          updated_at: new Date(),
        },
      });
    } else {
      await this.prisma.skip.update({
        where: { id: skip.id },
        data: { state: 'debited', updated_at: new Date() },
      });
    }

    try {
      return await this.finalizeDebitedSkip(skip, params.traceId, false);
    } catch (finalizeErr) {
      await this.compensateDebitedSkip(skip, finalizeErr, params.traceId);
      if (finalizeErr instanceof AppException) {
        throw finalizeErr;
      }
      throw AppException.serviceUnavailable('Failed to finalize level skip; coins were refunded.');
    }
  }

  async finalizeDebitedSkip(skip: Skip, traceId = '', replayed = false): Promise<SkipLevelsResult> {
    const now = new Date();
    const levelsList = buildLevelRange(skip.from_level, skip.to_level);

    await this.txHelper.runInTransaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO "user_levels" ("user_id", "current_level", "updated_at")
        VALUES (${skip.user_id}, 1, now())
        ON CONFLICT ("user_id") DO NOTHING
      `;

      const lockedRows = await tx.$queryRaw<Array<{ user_id: string; current_level: number }>>`
        SELECT "user_id", "current_level"
        FROM "user_levels"
        WHERE "user_id" = ${skip.user_id}
        FOR UPDATE
      `;
      const currentLevel = lockedRows[0]?.current_level ?? 1;
      if (currentLevel !== skip.from_level) {
        throw AppException.levelMismatch(
          `Cannot finalize skip ${skip.id}: current_level (${currentLevel}) != from_level (${skip.from_level}).`,
        );
      }

      const existing = await tx.levelRecord.findMany({
        where: {
          user_id: skip.user_id,
          level_number: { in: levelsList },
        },
        select: { level_number: true },
      });
      if (existing.length > 0) {
        throw AppException.levelMismatch(
          `Cannot finalize skip ${skip.id}: one or more target levels already recorded.`,
        );
      }

      for (const lvl of levelsList) {
        await tx.levelRecord.create({
          data: {
            user_id: skip.user_id,
            level_number: lvl,
            state: 'skipped',
            activity_id: null,
            skip_id: skip.id,
            config_version: skip.config_version,
            at: now,
          },
        });
      }

      await tx.userLevel.update({
        where: { user_id: skip.user_id },
        data: {
          current_level: skip.to_level,
          updated_at: now,
        },
      });

      await tx.skip.update({
        where: { id: skip.id },
        data: {
          state: 'done',
          updated_at: now,
        },
      });

      const eventId = generateEventId();
      const envelope = {
        event_id: eventId,
        type: 'level.skipped',
        version: 1,
        occurred_at: now.toISOString(),
        producer: 'progression-service',
        trace_id: traceId,
        payload: {
          user_id: skip.user_id,
          skip_id: skip.id,
          from_level: skip.from_level,
          to_level: skip.to_level,
          levels: levelsList,
        },
      };

      const validation = this.contracts.validate('level.skipped', envelope);
      if (!validation.valid) {
        throw new Error(`Invalid outgoing level.skipped event: ${validation.reason}`);
      }

      await tx.outbox.create({
        data: {
          id: eventId,
          topic: 'level.skipped',
          payload: envelope as Prisma.InputJsonValue,
        },
      });
    });

    return {
      skip_id: skip.id,
      from_level: skip.from_level,
      to_level: skip.to_level,
      levels: levelsList,
      cost: skip.cost,
      state: 'done',
      current_level: skip.to_level,
      config_version: skip.config_version,
      replayed,
    };
  }

  private async compensateDebitedSkip(skip: Skip, err: unknown, traceId: string): Promise<boolean> {
    const errCode = err instanceof AppException ? err.code : ErrorCode.INTERNAL;
    if (skip.cost > 0) {
      const refundOutcome = await this.walletClient.refund({
        owner_id: skip.user_id,
        ref_id: skip.id,
        amount: skip.cost,
        idempotency_key: `refund-${skip.id}`,
        trace_id: traceId,
      });
      if (refundOutcome.outcome !== 'ok') {
        this.logger.error(
          { skip_id: skip.id, reason: refundOutcome.reason },
          'Failed to refund debited skip; recovery job will retry',
        );
        return false;
      }
    }

    await this.prisma.skip.update({
      where: { id: skip.id },
      data: {
        state: 'refunded',
        error_code: errCode,
        updated_at: new Date(),
      },
    });
    return true;
  }

  async recoverStuckSkips(now = new Date()): Promise<RecoveryBatchResult> {
    const cutoff = new Date(now.getTime() - this.config.skipRecoveryAgeMs);
    const stuckSkips = await this.prisma.skip.findMany({
      where: {
        state: { in: ['pending', 'debited'] },
        updated_at: { lt: cutoff },
      },
      orderBy: { created_at: 'asc' },
      take: 50,
    });

    const summary: RecoveryBatchResult = {
      checked: stuckSkips.length,
      completed: 0,
      failed: 0,
      refunded: 0,
      pending: 0,
    };

    for (const skip of stuckSkips) {
      const outcome = await this.recoverSingleSkip(skip);
      summary[outcome] += 1;
    }

    return summary;
  }

  async recoverSingleSkip(skip: Skip): Promise<'completed' | 'failed' | 'refunded' | 'pending'> {
    let workingSkip = skip;

    if (workingSkip.state === 'pending') {
      if (workingSkip.cost > 0) {
        const debitOutcome = await this.walletClient.debit({
          owner_id: workingSkip.user_id,
          amount: workingSkip.cost,
          ref_id: workingSkip.id,
          idempotency_key: workingSkip.idempotency_key,
          trace_id: `recovery:${workingSkip.id}`,
        });

        if (debitOutcome.outcome === 'insufficient_coins' || debitOutcome.outcome === 'rejected') {
          await this.prisma.skip.update({
            where: { id: workingSkip.id },
            data: {
              state: 'failed',
              error_code:
                debitOutcome.outcome === 'insufficient_coins'
                  ? ErrorCode.INSUFFICIENT_COINS
                  : (debitOutcome.code ?? ErrorCode.VALIDATION_FAILED),
              updated_at: new Date(),
            },
          });
          return 'failed';
        }

        if (debitOutcome.outcome === 'unknown') {
          return 'pending';
        }

        workingSkip = await this.prisma.skip.update({
          where: { id: workingSkip.id },
          data: {
            state: 'debited',
            wallet_ledger_id: debitOutcome.ledger_id,
            updated_at: new Date(),
          },
        });
      } else {
        workingSkip = await this.prisma.skip.update({
          where: { id: workingSkip.id },
          data: { state: 'debited', updated_at: new Date() },
        });
      }
    }

    try {
      await this.finalizeDebitedSkip(workingSkip, `recovery:${workingSkip.id}`, false);
      return 'completed';
    } catch (err) {
      const refunded = await this.compensateDebitedSkip(
        workingSkip,
        err,
        `recovery:${workingSkip.id}`,
      );
      return refunded ? 'refunded' : 'pending';
    }
  }

  private async resolveExistingSkip(
    existing: Skip,
    userId: string,
    fromLevel: number,
    levels: number,
  ): Promise<SkipLevelsResult> {
    if (
      existing.user_id !== userId ||
      existing.from_level !== fromLevel ||
      existing.to_level !== fromLevel + levels
    ) {
      throw AppException.idempotencyConflict();
    }

    const terminal = await this.waitForTerminalIfInProgress(existing);
    return this.mapTerminalSkipToResult(terminal);
  }

  private async waitForTerminalIfInProgress(skip: Skip): Promise<Skip> {
    if (skip.state === 'done' || skip.state === 'failed' || skip.state === 'refunded') {
      return skip;
    }

    const deadline = Date.now() + this.config.httpClientTimeoutMs + 2000;
    let current: Skip | null = skip;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      current = await this.prisma.skip.findUnique({ where: { id: skip.id } });
      if (!current) {
        break;
      }
      if (current.state === 'done' || current.state === 'failed' || current.state === 'refunded') {
        return current;
      }
    }
    throw AppException.serviceUnavailable(
      'Skip with this Idempotency-Key is still in progress; retry shortly.',
    );
  }

  private mapTerminalSkipToResult(skip: Skip): SkipLevelsResult {
    if (skip.state === 'done') {
      return {
        skip_id: skip.id,
        from_level: skip.from_level,
        to_level: skip.to_level,
        levels: buildLevelRange(skip.from_level, skip.to_level),
        cost: skip.cost,
        state: 'done',
        current_level: skip.to_level,
        config_version: skip.config_version,
        replayed: true,
      };
    }

    if (skip.state === 'failed') {
      if (skip.error_code === ErrorCode.INSUFFICIENT_COINS) {
        throw AppException.insufficientCoins();
      }
      throw AppException.validationFailed('Previous skip attempt with this key failed.');
    }

    if (skip.error_code === ErrorCode.LEVEL_MISMATCH) {
      throw AppException.levelMismatch();
    }
    throw AppException.serviceUnavailable(
      'Previous skip attempt with this key failed and was refunded.',
    );
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}
