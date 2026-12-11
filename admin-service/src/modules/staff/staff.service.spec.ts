import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../common/config/app.config';
import { ErrorCode } from '../../common/errors/error-codes';
import { PasswordService } from '../../domain/password/password.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AdminRepository } from '../../repositories/admin.repository';
import { AdminSessionRepository } from '../../repositories/admin-session.repository';
import { StaffService } from './staff.service';

describe('StaffService', () => {
  let adminRepo: jest.Mocked<AdminRepository>;
  let sessionRepo: jest.Mocked<AdminSessionRepository>;
  let staffService: StaffService;

  beforeEach(() => {
    const cfg = {
      get: <T>(key: string, fallback?: T): T => {
        const vals: Record<string, string> = {
          ARGON2_MEMORY_KIB: '4096',
          ARGON2_TIME_COST: '2',
          ARGON2_PARALLELISM: '1',
        };
        return (vals[key] ?? fallback) as T;
      },
    } as unknown as ConfigService;

    const passwordService = new PasswordService(new AppConfig(cfg));

    adminRepo = {
      findByEmail: jest.fn().mockResolvedValue(null),
      findById: jest.fn(),
      findAllPublic: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(async (d) => ({
        id: d.id,
        email: d.email,
        role: d.role,
        active: true,
        last_login_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      })),
      deactivate: jest.fn().mockImplementation(async (id) => ({
        id,
        email: 'rev@chalobhaage.local',
        role: 'reviewer',
        active: false,
        last_login_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      })),
    } as unknown as jest.Mocked<AdminRepository>;

    sessionRepo = {
      revokeByAdminId: jest.fn().mockResolvedValue(3),
    } as unknown as jest.Mocked<AdminSessionRepository>;

    const txHelper = {
      runInTransaction: jest.fn().mockImplementation(async (fn) => fn({})),
    } as unknown as TransactionHelper;

    staffService = new StaffService(adminRepo, sessionRepo, passwordService, txHelper);
  });

  it('creates staff account with normalized email and argon2id password hash', async () => {
    const created = await staffService.createStaff({
      email: 'Reviewer@ChaloBhaage.local',
      password: 'StaffPassword1!',
      role: 'reviewer',
    });

    expect(created.email).toBe('reviewer@chalobhaage.local');
    expect(created.role).toBe('reviewer');
    expect(adminRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'reviewer@chalobhaage.local',
        passwordHash: expect.stringMatching(/^\$argon2id\$/),
      }),
    );
  });

  it('rejects duplicate staff email with EMAIL_TAKEN', async () => {
    adminRepo.findByEmail.mockResolvedValueOnce({
      id: 'adm_existing',
      email: 'dup@chalobhaage.local',
      password_hash: 'h',
      role: 'support',
      active: true,
      last_login_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    });

    await expect(
      staffService.createStaff({
        email: 'dup@chalobhaage.local',
        password: 'StaffPassword1!',
        role: 'support',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.EMAIL_TAKEN });
  });

  it('deactivates staff and revokes all their sessions atomically', async () => {
    adminRepo.findById.mockResolvedValueOnce({
      id: 'adm_target',
      email: 'rev@chalobhaage.local',
      password_hash: 'h',
      role: 'reviewer',
      active: true,
      last_login_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    });

    const res = await staffService.deactivateStaff('adm_target', 'adm_super');
    expect(res.admin.active).toBe(false);
    expect(res.revoked_sessions).toBe(3);
    expect(adminRepo.deactivate).toHaveBeenCalledWith('adm_target', expect.anything());
    expect(sessionRepo.revokeByAdminId).toHaveBeenCalledWith('adm_target', expect.anything());
  });

  it('prevents super_admin from self-deactivating', async () => {
    await expect(staffService.deactivateStaff('adm_super', 'adm_super')).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_FAILED,
    });
  });
});
