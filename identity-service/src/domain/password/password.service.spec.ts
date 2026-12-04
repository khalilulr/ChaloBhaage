import { ConfigService } from '@nestjs/config';
import { PasswordService } from './password.service';

describe('PasswordService', () => {
  let service: PasswordService;

  beforeEach(() => {
    const configMock = {
      get: (key: string, defaultValue?: unknown) => {
        if (key === 'app.argon2.memoryCost') return 4096; // Fast for unit tests
        if (key === 'app.argon2.timeCost') return 2; // argon2 requires timeCost >= 2
        if (key === 'app.argon2.parallelism') return 1;
        return defaultValue;
      },
    } as unknown as ConfigService;

    service = new PasswordService(configMock);
  });

  describe('validatePolicy', () => {
    it('should reject passwords shorter than 8 characters', () => {
      const res = service.validatePolicy('short');
      expect(res.valid).toBe(false);
      expect(res.errors[0]).toContain('at least 8 characters');
    });

    it('should reject passwords longer than 128 characters', () => {
      const longPass = 'a'.repeat(129);
      const res = service.validatePolicy(longPass);
      expect(res.valid).toBe(false);
      expect(res.errors[0]).toContain('at most 128 characters');
    });

    it('should accept valid passwords between 8 and 128 characters', () => {
      const res = service.validatePolicy('supersecret123');
      expect(res.valid).toBe(true);
      expect(res.errors).toHaveLength(0);
    });
  });

  describe('hash and verify', () => {
    it('should hash with argon2id and verify correctly', async () => {
      const raw = 'validPassword123!';
      const hash = await service.hash(raw);

      expect(hash.startsWith('$argon2id$')).toBe(true);
      const isMatch = await service.verify(raw, hash);
      expect(isMatch).toBe(true);

      const isWrongMatch = await service.verify('wrongPassword', hash);
      expect(isWrongMatch).toBe(false);

      const invalidHashMatch = await service.verify('any', 'invalid-argon-hash-format');
      expect(invalidHashMatch).toBe(false);
    });

    it('should run dummyHash without error to equalize timing', async () => {
      await expect(service.dummyHash()).resolves.toBeUndefined();
    });
  });
});
