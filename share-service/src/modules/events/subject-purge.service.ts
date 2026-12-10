import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CARD_STORAGE, CardStorage } from '../storage/card-storage.interface';

export interface SubjectPurgeResult {
  sharesDeleted: number;
  imagesDeleted: number;
  batches: number;
}

@Injectable()
export class SubjectPurgeService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CARD_STORAGE) private readonly cardStorage: CardStorage,
  ) {}

  /**
   * Purges all shares and stored PNG images belonging to `subjectId` in bounded batches.
   * Deletes each batch's S3 objects before deleting DB rows so partial failures remain retryable.
   * Safe to repeat (idempotent when remaining rows are 0).
   */
  async purgeSubjectInBatches(subjectId: string, batchSize: number): Promise<SubjectPurgeResult> {
    const limit = Math.max(1, batchSize);
    let sharesDeleted = 0;
    let imagesDeleted = 0;
    let batches = 0;

    while (true) {
      const batch = await this.prisma.share.findMany({
        where: { owner_id: subjectId },
        select: { id: true, image_key: true },
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        take: limit,
      });

      if (batch.length === 0) {
        break;
      }

      for (const share of batch) {
        await this.cardStorage.delete(share.image_key);
        imagesDeleted += 1;
      }

      const deleted = await this.prisma.share.deleteMany({
        where: { id: { in: batch.map((s) => s.id) } },
      });

      batches += 1;
      sharesDeleted += deleted.count;

      if (batch.length < limit) {
        break;
      }
    }

    return { sharesDeleted, imagesDeleted, batches };
  }
}
