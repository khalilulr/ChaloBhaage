import { AppConfig } from '../../common/config/app.config';
import { PrismaService } from '../../prisma/prisma.service';
import { CardStorage } from '../storage/card-storage.interface';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { NonRetryableEventError, ShareEventsHandler } from './share-events.handler';
import { SubjectPurgeService } from './subject-purge.service';

describe('SubjectPurgeService & ShareEventsHandler', () => {
  it('deletes shares and images in bounded batches and is safe to repeat', async () => {
    const shares = [
      { id: 'sh_1', owner_id: 'u_del', image_key: 'cards/2026/12/sh_1.png' },
      { id: 'sh_2', owner_id: 'u_del', image_key: 'cards/2026/12/sh_2.png' },
      { id: 'sh_3', owner_id: 'u_del', image_key: 'cards/2026/12/sh_3.png' },
      { id: 'sh_keep', owner_id: 'u_other', image_key: 'cards/2026/12/sh_keep.png' },
    ];
    const deletedKeys: string[] = [];

    const prisma = {
      share: {
        findMany: jest.fn(async ({ where, take }: { where: { owner_id: string }; take: number }) =>
          shares.filter((s) => s.owner_id === where.owner_id).slice(0, take),
        ),
        deleteMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
          const idSet = new Set(where.id.in);
          let count = 0;
          for (let i = shares.length - 1; i >= 0; i--) {
            if (idSet.has(shares[i].id)) {
              shares.splice(i, 1);
              count += 1;
            }
          }
          return { count };
        }),
      },
    } as unknown as PrismaService;

    const cardStorage = {
      delete: jest.fn(async (key: string) => {
        deletedKeys.push(key);
      }),
    } as unknown as CardStorage;

    const purge = new SubjectPurgeService(prisma, cardStorage);

    const first = await purge.purgeSubjectInBatches('u_del', 2);
    expect(first).toEqual({ sharesDeleted: 3, imagesDeleted: 3, batches: 2 });
    expect(deletedKeys).toEqual([
      'cards/2026/12/sh_1.png',
      'cards/2026/12/sh_2.png',
      'cards/2026/12/sh_3.png',
    ]);
    expect(shares).toHaveLength(1);
    expect(shares[0].id).toBe('sh_keep');

    const second = await purge.purgeSubjectInBatches('u_del', 2);
    expect(second).toEqual({ sharesDeleted: 0, imagesDeleted: 0, batches: 0 });
  });

  it('validates subject.deleted schema and deduplicates via processedEvents', async () => {
    const contracts = new ContractValidatorService();
    const processed = new Set<string>();
    const processedEvents = {
      exists: jest.fn(async (id: string) => processed.has(id)),
      markProcessed: jest.fn(async (id: string) => {
        if (processed.has(id)) return false;
        processed.add(id);
        return true;
      }),
    } as unknown as ProcessedEventsService;

    const subjectPurge = {
      purgeSubjectInBatches: jest.fn(async () => ({
        sharesDeleted: 2,
        imagesDeleted: 2,
        batches: 1,
      })),
    } as unknown as SubjectPurgeService;

    const handler = new ShareEventsHandler(
      { purgeBatchSize: 100 } as AppConfig,
      contracts,
      processedEvents,
      subjectPurge,
    );

    const validEvent = {
      event_id: 'ev_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
      type: 'subject.deleted',
      version: 1,
      occurred_at: '2026-12-10T10:00:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_1',
      payload: { subject_id: 'u_1', subject_type: 'user' },
    };

    await handler.handleRaw('subject.deleted', JSON.stringify(validEvent));
    await handler.handleRaw('subject.deleted', JSON.stringify(validEvent));
    expect(subjectPurge.purgeSubjectInBatches).toHaveBeenCalledTimes(1);

    await expect(handler.handleRaw('subject.deleted', '{bad json')).rejects.toThrow(
      NonRetryableEventError,
    );
    await expect(
      handler.handleEnvelope('subject.deleted', { ...validEvent, payload: { subject_id: '' } }),
    ).rejects.toThrow(NonRetryableEventError);
  });
});
