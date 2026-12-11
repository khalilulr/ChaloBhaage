import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { generateId } from '../../common/ids/generate-id';
import { PasswordService } from '../../domain/password/password.service';
import { AdminRepository } from '../../repositories/admin.repository';

@Injectable()
export class AdminSeedService implements OnModuleInit {
  private readonly logger = new Logger(AdminSeedService.name);

  constructor(
    private readonly adminRepo: AdminRepository,
    private readonly passwordService: PasswordService,
    private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env['DISABLE_ADMIN_SEED'] === 'true') {
      return;
    }
    await this.seedIfEmpty();
  }

  async seedIfEmpty(): Promise<boolean> {
    const email = this.config.seedAdminEmail;
    const password = this.config.seedAdminPassword;

    if (!email || !password) {
      return false;
    }

    const existingCount = await this.adminRepo.count();
    if (existingCount > 0) {
      return false;
    }

    const passwordHash = await this.passwordService.hash(password);
    try {
      await this.adminRepo.create({
        id: generateId.admin(),
        email,
        passwordHash,
        role: 'super_admin',
        active: true,
      });
      this.logger.log(`Seeded initial super_admin account (${email})`);
      return true;
    } catch (err: unknown) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return false;
      }
      throw err;
    }
  }
}
