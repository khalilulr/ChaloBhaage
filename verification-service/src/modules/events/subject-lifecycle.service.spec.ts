import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from './contract-validator.service';
import { OutboxRepository } from './outbox.repository';
import { ProcessedEventsRepository } from './processed-events.repository';
import { SubjectLifecycleService } from './subject-lifecycle.service';

describe('SubjectLifecycleService', () => {
  const configService = new ConfigService({
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    RABBITMQ_URL: 'amqp://localhost:5672',
    IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'int-tok',
    ACTIVITY_SERVICE_URL: 'http://localhost:3002',
    ACTIVITY_SERVICE_TOKEN: 'act-tok',
    MERGE_BATCH_SIZE: '2',
  });
  const appConfig = new AppConfig(configService);
  const contracts = new ContractValidatorService();

  it('merges in batches, keeps existing user baseline on type conflict, and publishes ack once', async () => {
    const processed = new Set<string>();
    const outboxInserts: Array<{ id: string; topic: string; payload: unknown }> = [];
    let assessmentsRemaining = 3;
    let appealsRemaining = 1;
    let guestBaselines = [
      { userId: 'g_1', type: 'run' },
      { userId: 'g_1', type: 'walk' },
    ];
    const userBaselines = new Set<string>(['run']);

    const prisma = {
      $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('');
        if (sql.includes('UPDATE "assessments"')) {
          const batch = Math.min(2, assessmentsRemaining);
          assessmentsRemaining -= batch;
          return batch;
        }
        if (sql.includes('UPDATE "appeals"')) {
          const batch = Math.min(2, appealsRemaining);
          appealsRemaining -= batch;
          return batch;
        }
        return 0;
      }),
      userBaseline: {
        findMany: jest.fn(async () => guestBaselines.slice(0, 2)),
      },
    } as unknown as PrismaService;

    const txClient = {
      userBaseline: {
        findUnique: jest.fn(async ({ where }: { where: { userId_type: { type: string } } }) =>
          userBaselines.has(where.userId_type.type)
            ? { userId: 'u_1', type: where.userId_type.type }
            : null,
        ),
        delete: jest.fn(async ({ where }: { where: { userId_type: { type: string } } }) => {
          guestBaselines = guestBaselines.filter((b) => b.type !== where.userId_type.type);
        }),
        update: jest.fn(async ({ where }: { where: { userId_type: { type: string } } }) => {
          userBaselines.add(where.userId_type.type);
          guestBaselines = guestBaselines.filter((b) => b.type !== where.userId_type.type);
        }),
      },
    } as unknown as Prisma.TransactionClient;

    const txHelper = {
      runInTransaction: jest.fn(async (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        fn(txClient),
      ),
    } as unknown as TransactionHelper;

    const processedRepo = {
      exists: jest.fn(async (id: string) => processed.has(id)),
      runOnce: jest.fn(
        async (id: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
          if (processed.has(id)) return { executed: false };
          processed.add(id);
          return { executed: true, result: await fn(txClient) };
        },
      ),
    } as unknown as ProcessedEventsRepository;

    const outboxRepo = {
      insertIdempotent: jest.fn(async (row: { id: string; topic: string; payload: unknown }) => {
        if (!outboxInserts.some((r) => r.id === row.id)) {
          outboxInserts.push(row);
        }
      }),
    } as unknown as OutboxRepository;

    const service = new SubjectLifecycleService(
      prisma,
      txHelper,
      appConfig,
      processedRepo,
      outboxRepo,
      contracts,
    );

    const envelope = {
      event_id: 'ev_merge_1',
      type: 'account.merged' as const,
      version: 1,
      occurred_at: '2026-12-01T06:00:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_1',
      payload: { merge_id: 'm_1', guest_id: 'g_1', user_id: 'u_1' },
    };

    await service.handleAccountMerged(envelope);
    await service.handleAccountMerged(envelope); // replay

    expect(assessmentsRemaining).toBe(0);
    expect(appealsRemaining).toBe(0);
    expect(guestBaselines).toHaveLength(0);
    expect(userBaselines).toEqual(new Set(['run', 'walk']));
    expect(outboxInserts).toHaveLength(1);
    expect(outboxInserts[0].id).toBe('ev_m_1_verification_ack');
    expect(contracts.validate('account.merge.acked', outboxInserts[0].payload)).toEqual({
      valid: true,
    });
  });

  it('purges subject rows in batches and handles repeat subject.deleted safely', async () => {
    const processed = new Set<string>();
    const counts = { reviews: 3, appeals: 1, assessments: 3, baselines: 2, blockEvents: 1 };

    const prisma = {
      $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('');
        if (sql.includes('DELETE FROM "reviews"')) {
          const n = Math.min(2, counts.reviews);
          counts.reviews -= n;
          return n;
        }
        if (sql.includes('DELETE FROM "appeals"')) {
          const n = Math.min(2, counts.appeals);
          counts.appeals -= n;
          return n;
        }
        if (sql.includes('DELETE FROM "assessments"')) {
          const n = Math.min(2, counts.assessments);
          counts.assessments -= n;
          return n;
        }
        if (sql.includes('DELETE FROM "user_baselines"')) {
          const n = Math.min(2, counts.baselines);
          counts.baselines -= n;
          return n;
        }
        if (sql.includes('DELETE FROM "levels_block_events"')) {
          const n = Math.min(2, counts.blockEvents);
          counts.blockEvents -= n;
          return n;
        }
        return 0;
      }),
      suspicionCounter: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    } as unknown as PrismaService;

    const service = new SubjectLifecycleService(
      prisma,
      {} as TransactionHelper,
      appConfig,
      {
        exists: jest.fn(async (id: string) => processed.has(id)),
        markProcessed: jest.fn(async (id: string) => {
          processed.add(id);
        }),
      } as unknown as ProcessedEventsRepository,
      {} as OutboxRepository,
      contracts,
    );

    const envelope = {
      event_id: 'ev_del_1',
      type: 'subject.deleted' as const,
      version: 1,
      occurred_at: '2026-12-01T06:00:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_2',
      payload: { subject_id: 'u_1', subject_type: 'user' as const },
    };

    await service.handleSubjectDeleted(envelope);
    await service.handleSubjectDeleted({ ...envelope, event_id: 'ev_del_2' });

    expect(counts).toEqual({
      reviews: 0,
      appeals: 0,
      assessments: 0,
      baselines: 0,
      blockEvents: 0,
    });
  });
});
