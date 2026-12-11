import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';
import { NonRetryableEventError, SubscriptionEventsHandler } from './subscription-events.handler';

describe('SubjectPurgeService & SubscriptionEventsHandler (subject.deleted)', () => {
  it('purges subject data in batches and is safe to repeat (purge twice)', async () => {
    const receipts = new Set(['r1', 'r2', 'r3']);
    const subscriptions = new Set(['s1', 's2']);
    const idemKeys = new Set(['k1']);
    const userPremium = new Set(['u_purge']);

    const tx = {
      $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('DELETE FROM "receipts"')) {
          const take = Array.from(receipts).slice(0, 2);
          take.forEach((id) => receipts.delete(id));
          return take.length;
        }
        if (sql.includes('DELETE FROM "subscriptions"')) {
          const take = Array.from(subscriptions).slice(0, 2);
          take.forEach((id) => subscriptions.delete(id));
          return take.length;
        }
        if (sql.includes('DELETE FROM "idempotency_keys"')) {
          const take = Array.from(idemKeys).slice(0, 2);
          take.forEach((id) => idemKeys.delete(id));
          return take.length;
        }
        return 0;
      }),
      userPremium: {
        deleteMany: jest.fn(async ({ where }: { where: { user_id: string } }) => {
          const had = userPremium.delete(where.user_id);
          return { count: had ? 1 : 0 };
        }),
      },
    };

    const txHelper = {
      runInTransaction: jest.fn(async <T>(fn: (t: unknown) => Promise<T>) => fn(tx)),
    } as unknown as TransactionHelper;

    const purgeService = new SubjectPurgeService(txHelper);

    const first = await purgeService.purgeSubjectInBatches('u_purge', 2);
    expect(first).toEqual({
      receiptsDeleted: 3,
      subscriptionsDeleted: 2,
      idempotencyKeysDeleted: 1,
      userPremiumDeleted: 1,
    });

    const second = await purgeService.purgeSubjectInBatches('u_purge', 2);
    expect(second).toEqual({
      receiptsDeleted: 0,
      subscriptionsDeleted: 0,
      idempotencyKeysDeleted: 0,
      userPremiumDeleted: 0,
    });
  });

  it('handles subject.deleted idempotently and rejects invalid envelopes as non-retryable', async () => {
    const processed = new Set<string>();
    const processedEvents = {
      exists: jest.fn(async (id: string) => processed.has(id)),
      markProcessed: jest.fn(async (id: string) => {
        if (processed.has(id)) return false;
        processed.add(id);
        return true;
      }),
    } as unknown as ProcessedEventsService;

    const purgeService = {
      purgeSubjectInBatches: jest.fn().mockResolvedValue({
        receiptsDeleted: 1,
        subscriptionsDeleted: 1,
        idempotencyKeysDeleted: 0,
        userPremiumDeleted: 1,
      }),
    } as unknown as SubjectPurgeService;

    const handler = new SubscriptionEventsHandler(
      new ContractValidatorService(),
      processedEvents,
      purgeService,
    );

    const msg = JSON.stringify({
      event_id: 'ev_del_1',
      type: 'subject.deleted',
      version: 1,
      occurred_at: '2026-12-09T12:00:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_del',
      payload: { subject_id: 'u_1', subject_type: 'user' },
    });

    await handler.handleRaw('subject.deleted', msg);
    await handler.handleRaw('subject.deleted', msg);
    expect(purgeService.purgeSubjectInBatches).toHaveBeenCalledTimes(1);

    await expect(handler.handleRaw('subject.deleted', '{bad json')).rejects.toThrow(
      NonRetryableEventError,
    );
    await expect(
      handler.handleRaw('subject.deleted', JSON.stringify({ type: 'subject.deleted' })),
    ).rejects.toThrow(NonRetryableEventError);
  });
});
