import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../common/config/app.config';
import { PasswordService } from './password.service';

function makePasswordService(memoryKib = '4096'): PasswordService {
  const cfg = {
    get: <T>(key: string, fallback?: T): T => {
      const overrides: Record<string, string> = {
        ARGON2_MEMORY_KIB: memoryKib,
        ARGON2_TIME_COST: '2',
        ARGON2_PARALLELISM: '1',
      };
      return (overrides[key] ?? fallback) as T;
    },
  } as unknown as ConfigService;
  return new PasswordService(new AppConfig(cfg));
}

describe('PasswordService (security)', () => {
  const service = makePasswordService();

  it('hashes with argon2id, produces unique salts, and handles password rehash', async () => {
    const h1 = await service.hash('StrongAdminPass1!');
    const h2 = await service.hash('StrongAdminPass1!');
    expect(h1.startsWith('$argon2id$')).toBe(true);
    expect(h1).not.toBe(h2);
    expect(await service.verify('StrongAdminPass1!', h1)).toBe(true);
    expect(await service.verify('WrongPass!', h1)).toBe(false);

    // Rehash with upgraded cost
    const upgraded = makePasswordService('8192');
    const rehashed = await upgraded.hash('StrongAdminPass1!');
    expect(rehashed).toContain('m=8192');
    expect(await upgraded.verify('StrongAdminPass1!', rehashed)).toBe(true);
  });

  it('returns false when verifying malformed hashes and runs dummyHash safely', async () => {
    expect(await service.verify('anything', 'not-an-argon2-hash')).toBe(false);
    await service.dummyHash();
    await service.dummyHash();
  });

  it('validates password policy 8..128 chars', () => {
    expect(service.validatePolicy('').valid).toBe(false);
    expect(service.validatePolicy('short').valid).toBe(false);
    expect(service.validatePolicy('a'.repeat(129)).valid).toBe(false);
    expect(service.validatePolicy('ValidPass123!').valid).toBe(true);
  });
});
