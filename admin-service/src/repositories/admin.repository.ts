import { Injectable } from '@nestjs/common';
import { Admin, AdminRole, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export type PublicAdminRecord = Omit<Admin, 'password_hash'>;

@Injectable()
export class AdminRepository {
  constructor(private readonly prisma: PrismaService) {}

  private client(tx?: Prisma.TransactionClient): Prisma.TransactionClient | PrismaService {
    return tx ?? this.prisma;
  }

  async count(tx?: Prisma.TransactionClient): Promise<number> {
    return this.client(tx).admin.count();
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<Admin | null> {
    return this.client(tx).admin.findUnique({ where: { id } });
  }

  async findByEmail(email: string, tx?: Prisma.TransactionClient): Promise<Admin | null> {
    return this.client(tx).admin.findUnique({
      where: { email: email.trim().toLowerCase() },
    });
  }

  async findAllPublic(tx?: Prisma.TransactionClient): Promise<PublicAdminRecord[]> {
    return this.client(tx).admin.findMany({
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        email: true,
        role: true,
        active: true,
        last_login_at: true,
        created_at: true,
        updated_at: true,
      },
    });
  }

  async create(
    data: {
      id: string;
      email: string;
      passwordHash: string;
      role: AdminRole;
      active?: boolean;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<PublicAdminRecord> {
    return this.client(tx).admin.create({
      data: {
        id: data.id,
        email: data.email.trim().toLowerCase(),
        password_hash: data.passwordHash,
        role: data.role,
        active: data.active ?? true,
      },
      select: {
        id: true,
        email: true,
        role: true,
        active: true,
        last_login_at: true,
        created_at: true,
        updated_at: true,
      },
    });
  }

  async updateLastLogin(id: string, at: Date, tx?: Prisma.TransactionClient): Promise<void> {
    await this.client(tx).admin.update({
      where: { id },
      data: { last_login_at: at },
    });
  }

  async deactivate(id: string, tx?: Prisma.TransactionClient): Promise<PublicAdminRecord> {
    return this.client(tx).admin.update({
      where: { id },
      data: { active: false },
      select: {
        id: true,
        email: true,
        role: true,
        active: true,
        last_login_at: true,
        created_at: true,
        updated_at: true,
      },
    });
  }
}
