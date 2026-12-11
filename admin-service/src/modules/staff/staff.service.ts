import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { generateId } from '../../common/ids/generate-id';
import { AdminRole } from '../../common/types/admin.types';
import { PasswordService } from '../../domain/password/password.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AdminRepository, PublicAdminRecord } from '../../repositories/admin.repository';
import { AdminSessionRepository } from '../../repositories/admin-session.repository';

@Injectable()
export class StaffService {
  constructor(
    private readonly adminRepo: AdminRepository,
    private readonly sessionRepo: AdminSessionRepository,
    private readonly passwordService: PasswordService,
    private readonly txHelper: TransactionHelper,
  ) {}

  async listStaff(): Promise<PublicAdminRecord[]> {
    return this.adminRepo.findAllPublic();
  }

  async createStaff(input: {
    email: string;
    password: string;
    role: AdminRole;
  }): Promise<PublicAdminRecord> {
    const policy = this.passwordService.validatePolicy(input.password);
    if (!policy.valid) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, policy.errors.join('; '));
    }

    const email = input.email.trim().toLowerCase();
    const existing = await this.adminRepo.findByEmail(email);
    if (existing) {
      throw new AppException(ErrorCode.EMAIL_TAKEN, 'An admin with this email already exists');
    }

    const passwordHash = await this.passwordService.hash(input.password);
    try {
      return await this.adminRepo.create({
        id: generateId.admin(),
        email,
        passwordHash,
        role: input.role,
        active: true,
      });
    } catch (err: unknown) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new AppException(ErrorCode.EMAIL_TAKEN, 'An admin with this email already exists');
      }
      throw err;
    }
  }

  async deactivateStaff(
    targetAdminId: string,
    actorAdminId: string,
  ): Promise<{ admin: PublicAdminRecord; revoked_sessions: number }> {
    if (targetAdminId === actorAdminId) {
      throw new AppException(
        ErrorCode.VALIDATION_FAILED,
        'Super admin cannot deactivate their own account',
      );
    }

    return this.txHelper.runInTransaction(async (tx) => {
      const existing = await this.adminRepo.findById(targetAdminId, tx);
      if (!existing) {
        throw AppException.notFound('Admin');
      }

      const updated = await this.adminRepo.deactivate(targetAdminId, tx);
      const revokedCount = await this.sessionRepo.revokeByAdminId(targetAdminId, tx);

      return {
        admin: updated,
        revoked_sessions: revokedCount,
      };
    });
  }
}
