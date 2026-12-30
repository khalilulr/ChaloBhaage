import { Prisma } from '@prisma/client';
import { HoldsService } from '../holds/holds.service';
import { LedgerService } from '../ledger/ledger.service';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { WalletEventsHandler } from './wallet-events.handler';

describe('wallet-service activity.deleted handling', () => {
  const validEnvelope = (overrides: Record<string, unknown> = {}) => ({
    event_id: 'ev_a_1_deleted',
    type: 'activity.deleted',
    version: 1,
    occurred_at: '2026-12-20T10:00:00.000Z',
    producer: 'activity-service',
    trace_id: 'tr_1',
    payload: {
      activity_id: 'a_1',
      owner_id: 'u_alice',
      owner_type: 'user',
      type: 'run',
      previous_status: 'verified',
      started_at: '2026-12-20T06:00:00.000Z',
      deleted_at: '2026-12-20T10:00:00.000Z',
    },
    ...overrides,
  });

  it('reverses credited coins once even if activity.deleted is delivered twice', async () => {
    const ledgerRows = new Map<
      string,
      { id: string; owner_id: string; owner_type: string; delta: number; idempotency_key: string }
    >();
    ledgerRows.set('activity:a_1', {
      id: 'led_1',
      owner_id: 'u_alice',
      owner_type: 'user',
      delta: 40,
      idempotency_key: 'activity:a_1',
    });

    const tx = {
      $executeRaw: jest.fn(async () => 1),
      hold: { findUnique: jest.fn(async () => null) },
      ledger: {
        findUnique: jest.fn(
          async ({ where }: { where: { id?: string; idempotency_key?: string } }) => {
            if (where.idempotency_key) return ledgerRows.get(where.idempotency_key) ?? null;
            return [...ledgerRows.values()].find((r) => r.id === where.id) ?? null;
          },
        ),
      },
    } as unknown as Prisma.TransactionClient;

    let balance = 100;
    const ledgerService = {
      getBalance: jest.fn(async () => balance),
      debitInTx: jest.fn(async (_tx, input) => {
        balance -= input.amount;
        ledgerRows.set(input.idempotency_key, {
          id: 'led_rev_1',
          owner_id: input.owner_id,
          owner_type: input.owner_type,
          delta: -input.amount,
          idempotency_key: input.idempotency_key,
        });
        return { balance, replayed: false };
      }),
      appendStatusHistoryInTx: jest.fn(async () => undefined),
      reverseHeldEntryInTx: jest.fn(async () => undefined),
    } as unknown as LedgerService;

    const holdsService = new HoldsService(
      {} as never,
      {} as never,
      ledgerService,
      {} as never,
      {} as never,
    );

    const r1 = await holdsService.handleActivityDeletedInTx(tx, {
      activity_id: 'a_1',
      owner_id: 'u_alice',
      owner_type: 'user',
    });
    const r2 = await holdsService.handleActivityDeletedInTx(tx, {
      activity_id: 'a_1',
      owner_id: 'u_alice',
      owner_type: 'user',
    });

    expect(r1).toEqual({ action: 'reversed_credit', reversed_amount: 40 });
    expect(r2).toEqual({ action: 'noop', reversed_amount: 0 });
    expect(balance).toBe(60);
    expect(ledgerService.debitInTx).toHaveBeenCalledTimes(1);
    expect(ledgerService.appendStatusHistoryInTx).toHaveBeenCalledWith(
      tx,
      'led_1',
      'reversed',
      'activity_deleted',
    );
  });

  it('is a safe no-op when an activity is deleted while pending (no hold or credit)', async () => {
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      hold: { findUnique: jest.fn(async () => null) },
      ledger: { findUnique: jest.fn(async () => null) },
    } as unknown as Prisma.TransactionClient;

    const ledgerService = {
      getBalance: jest.fn(),
      debitInTx: jest.fn(),
      appendStatusHistoryInTx: jest.fn(),
    } as unknown as LedgerService;

    const holdsService = new HoldsService(
      {} as never,
      {} as never,
      ledgerService,
      {} as never,
      {} as never,
    );

    const res = await holdsService.handleActivityDeletedInTx(tx, {
      activity_id: 'a_pending',
      owner_id: 'u_alice',
      owner_type: 'user',
    });
    expect(res).toEqual({ action: 'noop', reversed_amount: 0 });
    expect(ledgerService.debitInTx).not.toHaveBeenCalled();
  });

  it('validates activity.deleted contract and deduplicates via processedEvents', async () => {
    const seen = new Set<string>();
    const processedEvents = {
      runOnce: jest.fn(async (eventId: string, fn: (tx: unknown) => Promise<void>) => {
        if (seen.has(eventId)) return;
        seen.add(eventId);
        await fn({});
      }),
    } as unknown as ProcessedEventsService;

    const holdsService = {
      handleActivityDeletedInTx: jest.fn(async () => ({ action: 'noop', reversed_amount: 0 })),
    } as unknown as HoldsService;

    const handler = new WalletEventsHandler(
      {} as never,
      new ContractValidatorService(),
      processedEvents,
      holdsService,
      {} as never,
      {} as never,
      {} as never,
    );

    await handler.handleEnvelope('activity.deleted', validEnvelope());
    await handler.handleEnvelope('activity.deleted', validEnvelope());
    expect(holdsService.handleActivityDeletedInTx).toHaveBeenCalledTimes(1);
  });
});
