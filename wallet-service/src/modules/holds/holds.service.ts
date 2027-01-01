import { Inject, Injectable, Logger } from '@nestjs/common';
import { Hold, Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import {
  COIN_CONFIG_PROVIDER,
  CoinConfigProvider,
} from '../../common/config/wallet-config.provider';
import { AppException } from '../../common/errors/app.exception';
import { generateHoldId } from '../../common/ids/generate-id';
import {
  ActivityType,
  buildLedgerIdempotencyKey,
  computeCoins,
  computeHoldExpiryCutoff,
  decideHoldTransition,
  HoldDecision,
  HoldSnapshot,
  HoldState,
  PaceBaselineState,
  updatePaceBaseline,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import {
  CreditReason,
  LedgerMutationResult,
  LedgerService,
  OwnerType,
} from '../ledger/ledger.service';

export interface ActivityMeasurementInput {
  activity_id: string;
  owner_id: string;
  owner_type: OwnerType;
  type: ActivityType;
  distance_m: number;
  duration_s: number;
  avg_pace_s_per_km?: number | null;
  trace_id?: string;
}

export interface AppealResolvedInput {
  activity_id: string;
  appeal_id: string;
  user_id: string;
  outcome: 'overturned' | 'upheld';
  trace_id?: string;
}

export interface HoldTransitionResult {
  decision: HoldDecision;
  hold: HoldSnapshot | null;
  ledgerResult?: LedgerMutationResult;
}

function activityTypeToCreditReason(type: ActivityType | null | undefined): CreditReason {
  if (type === 'walk') return 'walk_verified';
  if (type === 'treadmill') return 'treadmill_verified';
  return 'run_verified';
}

function toHoldSnapshot(row: Hold): HoldSnapshot {
  return {
    id: row.id,
    owner_id: row.owner_id,
    activity_id: row.activity_id,
    amount: row.amount,
    state: row.state as HoldState,
    created_at: row.created_at,
    resolved_at: row.resolved_at,
    resolution: row.resolution,
  };
}

@Injectable()
export class HoldsService {
  private readonly logger = new Logger(HoldsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly ledgerService: LedgerService,
    private readonly appConfig: AppConfig,
    @Inject(COIN_CONFIG_PROVIDER) private readonly coinConfigProvider: CoinConfigProvider,
  ) {}

  async handleActivityFlagged(input: ActivityMeasurementInput): Promise<HoldTransitionResult> {
    return this.txHelper.runInTransaction((tx) => this.handleActivityFlaggedInTx(tx, input));
  }

  async handleActivityFlaggedInTx(
    tx: Prisma.TransactionClient,
    input: ActivityMeasurementInput,
  ): Promise<HoldTransitionResult> {
    await this.lockActivity(tx, input.activity_id);
    const resolved = await this.resolveOwner(tx, input.owner_id, input.owner_type);
    const resolvedInput = {
      ...input,
      owner_id: resolved.owner_id,
      owner_type: resolved.owner_type,
    };

    const { existingHold, alreadyCredited, activityLedgerKey } = await this.loadActivityState(
      tx,
      input.activity_id,
    );

    const { coins, factors, warnings } = await this.computeActivityCoins(tx, resolvedInput);
    this.logDomainWarnings(warnings, resolvedInput);

    const decision = decideHoldTransition({
      trigger: { kind: 'activity_flagged', computed_amount: coins },
      existing_hold: existingHold ? toHoldSnapshot(existingHold) : null,
      already_credited: alreadyCredited,
    });

    if (decision.action === 'create_hold') {
      const holdId = generateHoldId();
      let ledgerId: string | null = null;
      if (decision.amount > 0) {
        const heldLedger = await this.ledgerService.createHeldEntryInTx(tx, {
          owner_id: resolved.owner_id,
          owner_type: resolved.owner_type,
          amount: decision.amount,
          reason: activityTypeToCreditReason(input.type),
          ref_id: input.activity_id,
          idempotency_key: activityLedgerKey,
          meta: { factors, hold_id: holdId },
          status_reason: 'activity_flagged',
        });
        ledgerId = heldLedger.ledger_id;
      }

      const paceValue =
        factors.activity_pace_s_per_km !== null
          ? Math.round(factors.activity_pace_s_per_km * 100) / 100
          : null;
      const created = await tx.hold.create({
        data: {
          id: holdId,
          owner_id: resolved.owner_id,
          owner_type: resolved.owner_type,
          activity_id: input.activity_id,
          activity_type: input.type,
          avg_pace_s_per_km: paceValue !== null ? new Prisma.Decimal(paceValue) : null,
          amount: decision.amount,
          state: 'held',
          ledger_id: ledgerId,
        },
      });
      return { decision, hold: toHoldSnapshot(created) };
    }

    return { decision, hold: existingHold ? toHoldSnapshot(existingHold) : null };
  }

  async handleActivityVerified(input: ActivityMeasurementInput): Promise<HoldTransitionResult> {
    return this.txHelper.runInTransaction((tx) => this.handleActivityVerifiedInTx(tx, input));
  }

  async handleActivityVerifiedInTx(
    tx: Prisma.TransactionClient,
    input: ActivityMeasurementInput,
  ): Promise<HoldTransitionResult> {
    await this.lockActivity(tx, input.activity_id);
    const resolved = await this.resolveOwner(tx, input.owner_id, input.owner_type);
    const resolvedInput = {
      ...input,
      owner_id: resolved.owner_id,
      owner_type: resolved.owner_type,
    };

    const { existingHold, alreadyCredited, activityLedgerKey } = await this.loadActivityState(
      tx,
      input.activity_id,
    );

    const { coins, factors, warnings } = await this.computeActivityCoins(tx, resolvedInput);
    this.logDomainWarnings(warnings, resolvedInput);

    const decision = decideHoldTransition({
      trigger: { kind: 'activity_verified', computed_amount: coins },
      existing_hold: existingHold ? toHoldSnapshot(existingHold) : null,
      already_credited: alreadyCredited,
    });

    if (decision.action === 'credit_direct') {
      const ledgerResult = await this.ledgerService.creditInTx(tx, {
        owner_id: resolved.owner_id,
        owner_type: resolved.owner_type,
        amount: decision.amount,
        reason: activityTypeToCreditReason(input.type),
        ref_id: input.activity_id,
        idempotency_key: activityLedgerKey,
        meta: { factors },
        trace_id: input.trace_id,
      });
      await this.maybeUpdateBaseline(tx, {
        owner_id: resolved.owner_id,
        type: input.type,
        coins: decision.amount,
        outcome: 'credited',
        pace: factors.activity_pace_s_per_km,
      });
      return { decision, hold: null, ledgerResult };
    }

    if (decision.action === 'release_hold' && existingHold) {
      return this.applyHoldRelease(tx, existingHold, decision, {
        owner_type: (existingHold.owner_type as OwnerType) ?? resolved.owner_type,
        type: input.type,
        pace: factors.activity_pace_s_per_km,
        trace_id: input.trace_id,
      });
    }

    return { decision, hold: existingHold ? toHoldSnapshot(existingHold) : null };
  }

  async handleAppealResolved(input: AppealResolvedInput): Promise<HoldTransitionResult> {
    return this.txHelper.runInTransaction((tx) => this.handleAppealResolvedInTx(tx, input));
  }

  async handleAppealResolvedInTx(
    tx: Prisma.TransactionClient,
    input: AppealResolvedInput,
  ): Promise<HoldTransitionResult> {
    await this.lockActivity(tx, input.activity_id);
    const { existingHold, alreadyCredited, activityLedgerKey } = await this.loadActivityState(
      tx,
      input.activity_id,
    );

    const trigger =
      input.outcome === 'overturned'
        ? ({ kind: 'appeal_overturned' } as const)
        : ({ kind: 'appeal_upheld' } as const);

    const decision = decideHoldTransition({
      trigger,
      existing_hold: existingHold ? toHoldSnapshot(existingHold) : null,
      already_credited: alreadyCredited,
    });

    if (decision.action === 'release_hold' && existingHold) {
      return this.applyHoldRelease(tx, existingHold, decision, {
        owner_type: (existingHold.owner_type as OwnerType) ?? 'user',
        type: (existingHold.activity_type as ActivityType | null) ?? undefined,
        pace:
          existingHold.avg_pace_s_per_km !== null ? Number(existingHold.avg_pace_s_per_km) : null,
        trace_id: input.trace_id,
      });
    }

    if (decision.action === 'forfeit_hold' && existingHold) {
      const updated = await this.applyHoldForfeit(tx, existingHold, decision.resolution);
      return { decision, hold: toHoldSnapshot(updated) };
    }

    // If a directly-credited activity was rejected via reversal debit before an overturned appeal,
    // restore those reversed coins once without double-crediting.
    if (input.outcome === 'overturned' && existingHold === null && alreadyCredited) {
      const revRow = await tx.ledger.findUnique({
        where: { idempotency_key: `activity_rejected_rev:${input.activity_id}` },
      });
      if (revRow && revRow.delta < 0) {
        const restoreKey = `appeal_overturned_restore:${input.activity_id}`;
        const existingRestore = await tx.ledger.findUnique({
          where: { idempotency_key: restoreKey },
        });
        if (!existingRestore) {
          const origRow = await tx.ledger.findUnique({
            where: { idempotency_key: activityLedgerKey },
          });
          if (origRow) {
            await this.ledgerService.appendStatusHistoryInTx(
              tx,
              origRow.id,
              'released',
              'appeal_overturned',
            );
          }
          const ledgerResult = await this.ledgerService.creditInTx(tx, {
            owner_id: revRow.owner_id,
            owner_type: (revRow.owner_type as OwnerType) ?? 'user',
            amount: Math.abs(revRow.delta),
            reason: 'adjustment',
            ref_id: input.activity_id,
            idempotency_key: restoreKey,
            meta: {
              activity_id: input.activity_id,
              appeal_id: input.appeal_id,
              restored_reversal_id: revRow.id,
              resolution: 'appeal_overturned',
            },
            trace_id: input.trace_id,
          });
          return { decision, hold: null, ledgerResult };
        }
      }
    }

    return { decision, hold: existingHold ? toHoldSnapshot(existingHold) : null };
  }

  async resolveOwner(
    tx: Prisma.TransactionClient,
    ownerId: string,
    ownerType: OwnerType,
  ): Promise<{ owner_id: string; owner_type: OwnerType }> {
    const alias = await tx.walletAlias.findUnique({
      where: { guest_id: ownerId },
      select: { user_id: true },
    });
    if (alias) {
      return { owner_id: alias.user_id, owner_type: 'user' };
    }
    return { owner_id: ownerId, owner_type: ownerType };
  }

  async expireStaleHolds(now = new Date()): Promise<number> {
    return this.txHelper.runInTransaction((tx) => this.expireStaleHoldsInTx(tx, now));
  }

  async expireStaleHoldsInTx(tx: Prisma.TransactionClient, now = new Date()): Promise<number> {
    const expiryDays = this.appConfig.holdExpiryDays;
    const cutoff = computeHoldExpiryCutoff(now, expiryDays);
    const candidates = await tx.hold.findMany({
      where: {
        state: 'held',
        created_at: { lte: cutoff },
      },
      select: { activity_id: true },
    });

    let forfeitedCount = 0;
    for (const candidate of candidates) {
      await this.lockActivity(tx, candidate.activity_id);
      const { existingHold, alreadyCredited } = await this.loadActivityState(
        tx,
        candidate.activity_id,
      );
      const decision = decideHoldTransition({
        trigger: { kind: 'hold_expired', now, hold_expiry_days: expiryDays },
        existing_hold: existingHold ? toHoldSnapshot(existingHold) : null,
        already_credited: alreadyCredited,
      });
      if (decision.action === 'forfeit_hold' && existingHold) {
        await this.applyHoldForfeit(tx, existingHold, decision.resolution, now);
        forfeitedCount += 1;
      }
    }
    return forfeitedCount;
  }

  async handleActivityDeletedInTx(
    tx: Prisma.TransactionClient,
    input: {
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      trace_id?: string;
    },
  ): Promise<{ action: 'forfeited_hold' | 'reversed_credit' | 'noop'; reversed_amount: number }> {
    return this.reverseOrForfeitActivityInTx(tx, {
      ...input,
      resolution: 'activity_deleted',
    });
  }

  async handleActivityRejectedInTx(
    tx: Prisma.TransactionClient,
    input: {
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      trace_id?: string;
    },
  ): Promise<{ action: 'forfeited_hold' | 'reversed_credit' | 'noop'; reversed_amount: number }> {
    return this.reverseOrForfeitActivityInTx(tx, {
      ...input,
      resolution: 'activity_rejected',
    });
  }

  private async reverseOrForfeitActivityInTx(
    tx: Prisma.TransactionClient,
    input: {
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      resolution: 'activity_deleted' | 'activity_rejected';
      trace_id?: string;
    },
  ): Promise<{ action: 'forfeited_hold' | 'reversed_credit' | 'noop'; reversed_amount: number }> {
    await this.lockActivity(tx, input.activity_id);
    const { existingHold, activityLedgerKey } = await this.loadActivityState(tx, input.activity_id);

    // Do not re-reject coins that were already cleared and restored by an overturned appeal.
    if (
      input.resolution === 'activity_rejected' &&
      existingHold &&
      existingHold.state === 'released' &&
      existingHold.resolution === 'appeal_overturned'
    ) {
      return { action: 'noop', reversed_amount: 0 };
    }

    // 1. If a hold is currently active, forfeit the hold and mark its held ledger entry reversed.
    if (existingHold && existingHold.state === 'held') {
      await this.applyHoldForfeit(tx, existingHold, input.resolution);
      return { action: 'forfeited_hold', reversed_amount: existingHold.amount };
    }

    // 2. If coins were already credited/released for this activity, write a one-time reversal debit.
    const creditedRow = existingHold?.ledger_id
      ? await tx.ledger.findUnique({ where: { id: existingHold.ledger_id } })
      : await tx.ledger.findUnique({ where: { idempotency_key: activityLedgerKey } });

    if (!creditedRow || creditedRow.delta <= 0) {
      return { action: 'noop', reversed_amount: 0 };
    }

    const revKey = `${input.resolution}_rev:${input.activity_id}`;
    const [existingDelRev, existingRejRev] = await Promise.all([
      tx.ledger.findUnique({
        where: { idempotency_key: `activity_deleted_rev:${input.activity_id}` },
        select: { id: true, delta: true },
      }),
      tx.ledger.findUnique({
        where: { idempotency_key: `activity_rejected_rev:${input.activity_id}` },
        select: { id: true, delta: true },
      }),
    ]);
    if (existingDelRev || existingRejRev) {
      return { action: 'noop', reversed_amount: 0 };
    }

    const currentBalance = await this.ledgerService.getBalance(creditedRow.owner_id, tx);
    const debitAmount = Math.min(creditedRow.delta, Math.max(0, currentBalance));
    if (debitAmount > 0) {
      await this.ledgerService.debitInTx(tx, {
        owner_id: creditedRow.owner_id,
        owner_type: (creditedRow.owner_type as OwnerType) ?? input.owner_type,
        amount: debitAmount,
        reason: 'adjustment',
        ref_id: input.activity_id,
        idempotency_key: revKey,
        meta: {
          activity_id: input.activity_id,
          reversed_ledger_id: creditedRow.id,
          resolution: input.resolution,
        },
        trace_id: input.trace_id,
        internal: true,
      });
    }

    await this.ledgerService.appendStatusHistoryInTx(
      tx,
      creditedRow.id,
      'reversed',
      input.resolution,
    );
    return { action: 'reversed_credit', reversed_amount: debitAmount };
  }

  async forfeitHoldsForSubject(ownerId: string): Promise<number> {
    const held = await this.prisma.hold.findMany({
      where: { owner_id: ownerId, state: 'held' },
      select: { activity_id: true },
    });

    let forfeitedCount = 0;
    for (const row of held) {
      const forfeited = await this.txHelper.runInTransaction(async (tx) => {
        await this.lockActivity(tx, row.activity_id);
        const { existingHold, alreadyCredited } = await this.loadActivityState(tx, row.activity_id);
        const decision = decideHoldTransition({
          trigger: { kind: 'subject_deleted' },
          existing_hold: existingHold ? toHoldSnapshot(existingHold) : null,
          already_credited: alreadyCredited,
        });
        if (decision.action === 'forfeit_hold' && existingHold) {
          await this.applyHoldForfeit(tx, existingHold, decision.resolution);
          return true;
        }
        return false;
      });
      if (forfeited) {
        forfeitedCount += 1;
      }
    }
    return forfeitedCount;
  }

  async adminResolveHold(
    holdId: string,
    action: 'release' | 'forfeit',
    traceId?: string,
  ): Promise<HoldTransitionResult> {
    return this.txHelper.runInTransaction(async (tx) => {
      const holdById = await tx.hold.findUnique({ where: { id: holdId } });
      if (!holdById) {
        throw AppException.notFound('Hold');
      }

      await this.lockActivity(tx, holdById.activity_id);
      const { existingHold, alreadyCredited } = await this.loadActivityState(
        tx,
        holdById.activity_id,
      );

      const decision = decideHoldTransition({
        trigger: { kind: action === 'release' ? 'admin_release' : 'admin_forfeit' },
        existing_hold: existingHold ? toHoldSnapshot(existingHold) : null,
        already_credited: alreadyCredited,
      });

      if (decision.action === 'conflict') {
        if (decision.reason === 'hold_not_found') {
          throw AppException.notFound('Hold');
        }
        throw AppException.validationFailed(`Hold cannot be ${action}d: ${decision.reason}.`);
      }

      if (decision.action === 'release_hold' && existingHold) {
        return this.applyHoldRelease(tx, existingHold, decision, {
          owner_type: (existingHold.owner_type as OwnerType) ?? 'user',
          type: (existingHold.activity_type as ActivityType | null) ?? undefined,
          pace:
            existingHold.avg_pace_s_per_km !== null ? Number(existingHold.avg_pace_s_per_km) : null,
          trace_id: traceId,
        });
      }

      if (decision.action === 'forfeit_hold' && existingHold) {
        const updated = await this.applyHoldForfeit(tx, existingHold, decision.resolution);
        return { decision, hold: toHoldSnapshot(updated) };
      }

      return { decision, hold: existingHold ? toHoldSnapshot(existingHold) : null };
    });
  }

  private async applyHoldRelease(
    tx: Prisma.TransactionClient,
    existingHold: Hold,
    decision: Extract<HoldDecision, { action: 'release_hold' }>,
    context: {
      owner_type: OwnerType;
      type?: ActivityType;
      pace: number | null;
      trace_id?: string;
    },
  ): Promise<HoldTransitionResult> {
    const updatedHold = await tx.hold.update({
      where: { id: existingHold.id },
      data: {
        state: 'released',
        resolution: decision.resolution,
        resolved_at: new Date(),
      },
    });

    let ledgerResult: LedgerMutationResult | undefined;
    if (decision.write_ledger) {
      const creditReason = activityTypeToCreditReason(
        context.type ?? (existingHold.activity_type as ActivityType | null),
      );
      if (existingHold.ledger_id) {
        const releaseRes = await this.ledgerService.releaseHeldEntryInTx(tx, {
          ledger_id: existingHold.ledger_id,
          owner_id: existingHold.owner_id,
          owner_type: context.owner_type,
          amount: decision.amount,
          reason: creditReason,
          ref_id: existingHold.activity_id,
          resolution: decision.resolution,
          trace_id: context.trace_id,
        });
        const ledgerRow = await tx.ledger.findUnique({
          where: { id: existingHold.ledger_id },
        });
        if (ledgerRow) {
          ledgerResult = {
            ledger: {
              id: ledgerRow.id,
              owner_id: ledgerRow.owner_id,
              owner_type: ledgerRow.owner_type as OwnerType,
              delta: ledgerRow.delta,
              reason: ledgerRow.reason,
              ref_id: ledgerRow.ref_id,
              idempotency_key: ledgerRow.idempotency_key,
              meta: (ledgerRow.meta as Record<string, unknown>) ?? {},
              created_at: ledgerRow.created_at,
            },
            balance: releaseRes.balance,
            replayed: releaseRes.replayed,
          };
        }
      } else {
        const activityLedgerKey = buildLedgerIdempotencyKey({
          kind: 'activity',
          activity_id: existingHold.activity_id,
        });
        ledgerResult = await this.ledgerService.creditInTx(tx, {
          owner_id: existingHold.owner_id,
          owner_type: context.owner_type,
          amount: decision.amount,
          reason: creditReason,
          ref_id: existingHold.activity_id,
          idempotency_key: activityLedgerKey,
          meta: {
            hold_id: existingHold.id,
            resolution: decision.resolution,
          },
          trace_id: context.trace_id,
        });
        await tx.hold.update({
          where: { id: existingHold.id },
          data: { ledger_id: ledgerResult.ledger.id },
        });
        await this.ledgerService.appendStatusHistoryInTx(
          tx,
          ledgerResult.ledger.id,
          'released',
          decision.resolution,
        );
      }
    }

    const effectiveType = context.type ?? (existingHold.activity_type as ActivityType | null);
    const effectivePace =
      context.pace ??
      (existingHold.avg_pace_s_per_km !== null ? Number(existingHold.avg_pace_s_per_km) : null);

    if (decision.update_baseline && effectiveType) {
      await this.maybeUpdateBaseline(tx, {
        owner_id: existingHold.owner_id,
        type: effectiveType,
        coins: decision.amount,
        outcome: 'hold_released',
        pace: effectivePace,
      });
    }

    return {
      decision,
      hold: toHoldSnapshot(updatedHold),
      ledgerResult,
    };
  }

  private async applyHoldForfeit(
    tx: Prisma.TransactionClient,
    existingHold: Hold,
    resolution: string,
    now = new Date(),
  ): Promise<Hold> {
    const updated = await tx.hold.update({
      where: { id: existingHold.id },
      data: {
        state: 'forfeited',
        resolution,
        resolved_at: now,
      },
    });
    if (existingHold.ledger_id) {
      await this.ledgerService.reverseHeldEntryInTx(tx, {
        ledger_id: existingHold.ledger_id,
        resolution,
      });
    }
    return updated;
  }

  private async lockActivity(tx: Prisma.TransactionClient, activityId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`activity:${activityId}`}))`;
  }

  private async loadActivityState(tx: Prisma.TransactionClient, activityId: string) {
    const activityLedgerKey = buildLedgerIdempotencyKey({
      kind: 'activity',
      activity_id: activityId,
    });
    const [existingHold, existingCredit] = await Promise.all([
      tx.hold.findUnique({ where: { activity_id: activityId } }),
      tx.ledger.findUnique({ where: { idempotency_key: activityLedgerKey }, select: { id: true } }),
    ]);
    return {
      existingHold,
      alreadyCredited: existingHold ? existingHold.state === 'released' : existingCredit !== null,
      activityLedgerKey,
    };
  }

  private async computeActivityCoins(
    tx: Prisma.TransactionClient,
    input: ActivityMeasurementInput,
  ) {
    let baseline: PaceBaselineState | null = null;
    let tier: string | null = null;

    if (input.type === 'run' || input.type === 'walk') {
      const [baselineRow, tierRow] = await Promise.all([
        tx.paceBaseline.findUnique({
          where: { owner_id_type: { owner_id: input.owner_id, type: input.type } },
        }),
        tx.ownerTier.findUnique({
          where: { owner_id_type: { owner_id: input.owner_id, type: input.type } },
        }),
      ]);
      if (baselineRow) {
        baseline = {
          runs_count: baselineRow.runs_count,
          avg_pace_s_per_km:
            baselineRow.avg_pace_s_per_km !== null ? Number(baselineRow.avg_pace_s_per_km) : null,
        };
      }
      tier = tierRow?.tier ?? null;
    }

    return computeCoins({
      type: input.type,
      distance_m: input.distance_m,
      duration_s: input.duration_s,
      avg_pace_s_per_km: input.avg_pace_s_per_km,
      baseline,
      tier,
      config: this.coinConfigProvider.getConfig(),
    });
  }

  private async maybeUpdateBaseline(
    tx: Prisma.TransactionClient,
    params: {
      owner_id: string;
      type: ActivityType;
      coins: number;
      outcome: 'credited' | 'hold_released';
      pace: number | null;
    },
  ): Promise<void> {
    if (params.type !== 'run' && params.type !== 'walk') {
      return;
    }

    const currentRow = await tx.paceBaseline.findUnique({
      where: { owner_id_type: { owner_id: params.owner_id, type: params.type } },
    });

    const currentState: PaceBaselineState | null = currentRow
      ? {
          runs_count: currentRow.runs_count,
          avg_pace_s_per_km:
            currentRow.avg_pace_s_per_km !== null ? Number(currentRow.avg_pace_s_per_km) : null,
        }
      : null;

    const updated = updatePaceBaseline({
      type: params.type,
      coins: params.coins,
      outcome: params.outcome,
      activity_pace_s_per_km: params.pace,
      current: currentState,
      baseline_alpha: this.coinConfigProvider.getConfig().speed.baseline_alpha,
    });

    if (!updated.updated || updated.next.avg_pace_s_per_km === null) {
      return;
    }

    const nextAvgDecimal = new Prisma.Decimal(updated.next.avg_pace_s_per_km);
    await tx.paceBaseline.upsert({
      where: { owner_id_type: { owner_id: params.owner_id, type: params.type } },
      create: {
        owner_id: params.owner_id,
        type: params.type,
        runs_count: updated.next.runs_count,
        avg_pace_s_per_km: nextAvgDecimal,
      },
      update: {
        runs_count: updated.next.runs_count,
        avg_pace_s_per_km: nextAvgDecimal,
        updated_at: new Date(),
      },
    });
  }

  private logDomainWarnings(warnings: string[], input: ActivityMeasurementInput): void {
    for (const warning of warnings) {
      this.logger.warn(
        {
          warning,
          activity_id: input.activity_id,
          owner_id: input.owner_id,
          type: input.type,
          distance_m: input.distance_m,
          duration_s: input.duration_s,
        },
        'Domain warning during coin computation',
      );
    }
  }
}
