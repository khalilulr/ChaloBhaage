import { Injectable } from '@nestjs/common';
import { AdminAudit, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface CreateAuditEntry {
  id: string;
  adminId: string | null;
  role: string | null;
  method: string;
  route: string;
  target: string | null;
  requestSummary: Record<string, unknown>;
  status: number;
}

export interface AuditListFilter {
  adminId?: string;
  route?: string;
  target?: string;
  method?: string;
  from?: Date;
  to?: Date;
  limit: number;
  offset: number;
}

@Injectable()
export class AdminAuditRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(entry: CreateAuditEntry, tx?: Prisma.TransactionClient): Promise<AdminAudit> {
    const client = tx ?? this.prisma;
    return client.adminAudit.create({
      data: {
        id: entry.id,
        admin_id: entry.adminId,
        role: entry.role,
        method: entry.method,
        route: entry.route,
        target: entry.target,
        request_summary: entry.requestSummary as Prisma.InputJsonValue,
        status: entry.status,
      },
    });
  }

  async findMany(filter: AuditListFilter): Promise<{ items: AdminAudit[]; total: number }> {
    const atFilter: Prisma.DateTimeFilter = {};
    if (filter.from) atFilter.gte = filter.from;
    if (filter.to) atFilter.lte = filter.to;

    const where: Prisma.AdminAuditWhereInput = {
      ...(filter.adminId ? { admin_id: filter.adminId } : {}),
      ...(filter.route ? { route: filter.route } : {}),
      ...(filter.target ? { target: filter.target } : {}),
      ...(filter.method ? { method: filter.method.toUpperCase() } : {}),
      ...(filter.from || filter.to ? { at: atFilter } : {}),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.adminAudit.findMany({
        where,
        orderBy: { at: 'desc' },
        take: filter.limit,
        skip: filter.offset,
      }),
      this.prisma.adminAudit.count({ where }),
    ]);

    return { items, total };
  }
}
