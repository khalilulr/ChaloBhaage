import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../common/config/app.config';
import { PasswordService } from './password.service';

describe('PasswordService', () => {
  const cfg = {
    get: <T>(key: string, fallback?: T): T => {
      const overrides: Record<string, string> = {
        ARGON2_MEMORY_KIB: '4096',
        ARGON2_TIME_COST: '2',
        ARGON2_PARALLELISM: '1',
      };
      return (overrides[key] ?? fallback) as T;
    },
  } as unknown as ConfigService;

  const service = new PasswordService(new AppConfig(cfg));

  it('hashes with argon2id and verifies passwords', async () => {
    const hash = await service.hash('StrongAdminPass1!');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await service.verify('StrongAdminPass1!', hash)).toBe(true);
    expect(await service.verify('WrongPass!', hash)).toBe(false);
  });

  it('validates password policy 8..128 chars', () => {
    expect(service.validatePolicy('short').valid).toBe(false);
    expect(service.validatePolicy('a'.repeat(129)).valid).toBe(false);
    expect(service.validatePolicy('ValidPass123!').valid).toBe(true);
  });
});
