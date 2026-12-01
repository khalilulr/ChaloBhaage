import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';

@Injectable()
export class TransactionHelper {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Executes `fn` inside a single Prisma interactive transaction so domain writes
   * and outbox inserts commit or roll back atomically.
   */
  async runInTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(tx));
  }
}
