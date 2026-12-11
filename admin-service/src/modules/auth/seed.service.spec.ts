import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../common/config/app.config';
import { PasswordService } from '../../domain/password/password.service';
import { AdminRepository } from '../../repositories/admin.repository';
import { AdminSeedService } from './seed.service';

function makeConfig(email: string, password: string): AppConfig {
  const cfg = {
    get: <T>(key: string, fallback?: T): T => {
      const vals: Record<string, string> = {
        SEED_ADMIN_EMAIL: email,
        SEED_ADMIN_PASSWORD: password,
        ARGON2_MEMORY_KIB: '4096',
        ARGON2_TIME_COST: '2',
        ARGON2_PARALLELISM: '1',
      };
      return (vals[key] ?? fallback) as T;
    },
  } as unknown as ConfigService;
  return new AppConfig(cfg);
}

describe('AdminSeedService', () => {
  it('seeds super_admin when no admin exists', async () => {
    const appConfig = makeConfig('Owner@ChaloBhaage.local', 'SeedPass123!');
    const passwordService = new PasswordService(appConfig);
    const adminRepo = {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({}),
    } as unknown as jest.Mocked<AdminRepository>;

    const seed = new AdminSeedService(adminRepo, passwordService, appConfig);
    const created = await seed.seedIfEmpty();

    expect(created).toBe(true);
    expect(adminRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'owner@chalobhaage.local',
        role: 'super_admin',
        active: true,
      }),
    );
  });

  it('skips seeding when admins already exist', async () => {
    const appConfig = makeConfig('owner@chalobhaage.local', 'SeedPass123!');
    const passwordService = new PasswordService(appConfig);
    const adminRepo = {
      count: jest.fn().mockResolvedValue(1),
      create: jest.fn(),
    } as unknown as jest.Mocked<AdminRepository>;

    const seed = new AdminSeedService(adminRepo, passwordService, appConfig);
    expect(await seed.seedIfEmpty()).toBe(false);
    expect(adminRepo.create).not.toHaveBeenCalled();
  });

  it('skips seeding when env vars are missing', async () => {
    const appConfig = makeConfig('', '');
    const passwordService = new PasswordService(appConfig);
    const adminRepo = {
      count: jest.fn(),
      create: jest.fn(),
    } as unknown as jest.Mocked<AdminRepository>;

    const seed = new AdminSeedService(adminRepo, passwordService, appConfig);
    expect(await seed.seedIfEmpty()).toBe(false);
    expect(adminRepo.count).not.toHaveBeenCalled();
  });
});
