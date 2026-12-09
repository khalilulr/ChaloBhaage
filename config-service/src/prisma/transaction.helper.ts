import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';

@Injectable()
export class TransactionHelper {
  constructor(private readonly prisma: PrismaService) {}

  async runInTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(tx), {
      maxWait: 10_000,
      timeout: 30_000,
    });
  }
}
