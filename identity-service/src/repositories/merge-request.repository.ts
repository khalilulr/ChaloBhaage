import { Injectable } from '@nestjs/common';
import { MergeRequest, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class MergeRequestRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    data: { id: string; guestId: string; userId: string },
    tx?: Prisma.TransactionClient,
  ): Promise<MergeRequest> {
    const client = tx ?? this.prisma;
    return client.mergeRequest.create({
      data: {
        id: data.id,
        guestId: data.guestId,
        userId: data.userId,
      },
    });
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<MergeRequest | null> {
    const client = tx ?? this.prisma;
    return client.mergeRequest.findUnique({
      where: { id },
    });
  }

  /**
   * Removes a service from pending_services array and marks complete if all services have acked.
   */
  async removeService(
    mergeId: string,
    service: string,
    tx?: Prisma.TransactionClient,
  ): Promise<MergeRequest | null> {
    const run = async (client: Prisma.TransactionClient): Promise<MergeRequest | null> => {
      // Use raw SQL array_remove to atomically modify PostgreSQL text[]
      await client.$executeRaw`
        UPDATE merge_requests
        SET pending_services = array_remove(pending_services, ${service})
        WHERE id = ${mergeId}
      `;

      // Check current state of pending_services
      const updated = await client.mergeRequest.findUnique({
        where: { id: mergeId },
      });

      if (!updated) {
        return null;
      }

      // If pending_services array is empty, mark state complete
      if (updated.pendingServices.length === 0 && updated.state !== 'complete') {
        return client.mergeRequest.update({
          where: { id: mergeId },
          data: { state: 'complete' },
        });
      }

      return updated;
    };

    return tx ? run(tx) : this.prisma.$transaction(run);
  }
}
