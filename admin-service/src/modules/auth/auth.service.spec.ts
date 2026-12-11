import { ConfigService } from '@nestjs/config';
import { Admin, AdminSession } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PasswordService } from '../../domain/password/password.service';
import { TokenService } from '../../domain/token/token.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AdminRepository } from '../../repositories/admin.repository';
import { AdminSessionRepository } from '../../repositories/admin-session.repository';
import { AuthService } from './auth.service';

function makeAppConfig(): AppConfig {
  const cfg = {
    get: <T>(key: string, fallback?: T): T => {
      const vals: Record<string, string> = {
        NODE_ENV: 'test',
        ADMIN_ACCESS_TOKEN_TTL_S: '900',
        ADMIN_REFRESH_TOKEN_TTL_DAYS: '7',
        ARGON2_MEMORY_KIB: '4096',
        ARGON2_TIME_COST: '2',
        ARGON2_PARALLELISM: '1',
      };
      return (vals[key] ?? fallback) as T;
    },
  } as unknown as ConfigService;
  return new AppConfig(cfg);
}

describe('AuthService', () => {
  let adminRepo: jest.Mocked<AdminRepository>;
  let sessionRepo: jest.Mocked<AdminSessionRepository>;
  let passwordService: PasswordService;
  let tokenService: TokenService;
  let txHelper: TransactionHelper;
  let authService: AuthService;
  let activeAdmin: Admin;

  beforeEach(async () => {
    const appConfig = makeAppConfig();
    passwordService = new PasswordService(appConfig);
    tokenService = new TokenService(appConfig);
    const hash = await passwordService.hash('CorrectPass123!');

    activeAdmin = {
      id: 'adm_01',
      email: 'super@chalobhaage.local',
      password_hash: hash,
      role: 'super_admin',
      active: true,
      last_login_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };

    adminRepo = {
      count: jest.fn(),
      findById: jest.fn().mockResolvedValue(activeAdmin),
      findByEmail: jest.fn().mockResolvedValue(activeAdmin),
      findAllPublic: jest.fn(),
      create: jest.fn(),
      updateLastLogin: jest.fn().mockResolvedValue(undefined),
      deactivate: jest.fn(),
    } as unknown as jest.Mocked<AdminRepository>;

    sessionRepo = {
      create: jest.fn().mockImplementation(async (d) => d as unknown as AdminSession),
      findValidByHash: jest.fn(),
      findUsedByHash: jest.fn(),
      findByHash: jest.fn(),
      markUsedIfUnused: jest.fn().mockResolvedValue(true),
      revokeFamily: jest.fn().mockResolvedValue(1),
      revokeByAdminId: jest.fn().mockResolvedValue(1),
    } as unknown as jest.Mocked<AdminSessionRepository>;

    txHelper = {
      runInTransaction: jest.fn().mockImplementation(async (fn) => fn({})),
    } as unknown as TransactionHelper;

    authService = new AuthService(
      adminRepo,
      sessionRepo,
      passwordService,
      tokenService,
      txHelper,
      appConfig,
    );
  });

  it('logs in valid admin, updates last_login_at, and issues RS256 + refresh token', async () => {
    const res = await authService.login('Super@ChaloBhaage.local', 'CorrectPass123!');
    expect(res.admin).toEqual({
      id: 'adm_01',
      email: 'super@chalobhaage.local',
      role: 'super_admin',
    });
    expect(res.refresh_token).toMatch(/^art_/);
    const claims = await tokenService.verifyAccessToken(res.access_token);
    expect(claims).toEqual({ sub: 'adm_01', role: 'super_admin', type: 'admin' });
    expect(adminRepo.updateLastLogin).toHaveBeenCalledTimes(1);
    expect(sessionRepo.create).toHaveBeenCalledTimes(1);
  });

  it('locks account after 5 failures in 15 minutes and unlocks after 15 minutes', async () => {
    let now = 1_700_000_000_000;
    authService.setNowProvider(() => now);

    for (let i = 0; i < 5; i++) {
      await expect(
        authService.login('super@chalobhaage.local', 'WrongPass!'),
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_CREDENTIALS });
    }

    await expect(
      authService.login('super@chalobhaage.local', 'CorrectPass123!'),
    ).rejects.toMatchObject({ code: ErrorCode.RATE_LIMITED });

    now += 15 * 60 * 1000 + 1;
    const res = await authService.login('super@chalobhaage.local', 'CorrectPass123!');
    expect(res.admin.id).toBe('adm_01');
  });

  it('rejects deactivated admin login', async () => {
    adminRepo.findByEmail.mockResolvedValue({ ...activeAdmin, active: false });
    await expect(
      authService.login('super@chalobhaage.local', 'CorrectPass123!'),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_DISABLED });
  });

  it('rotates refresh token and revokes entire family on reuse', async () => {
    const validSession: AdminSession = {
      id: 'asess_1',
      admin_id: 'adm_01',
      family_id: 'asess_fam_1',
      refresh_hash: 'hash_1',
      expires_at: new Date(Date.now() + 60_000),
      used_at: null,
      revoked_at: null,
      created_at: new Date(),
    };
    sessionRepo.findValidByHash.mockResolvedValueOnce(validSession);

    const rotated = await authService.refresh('art_token1');
    expect(rotated.refresh_token).toMatch(/^art_/);
    expect(sessionRepo.markUsedIfUnused).toHaveBeenCalledWith('asess_1', expect.anything());
    expect(sessionRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ familyId: 'asess_fam_1', adminId: 'adm_01' }),
      expect.anything(),
    );

    // Replay of used token triggers family revocation
    sessionRepo.findValidByHash.mockResolvedValueOnce(null);
    sessionRepo.findUsedByHash.mockResolvedValueOnce({ ...validSession, used_at: new Date() });

    await expect(authService.refresh('art_token1')).rejects.toMatchObject({
      code: ErrorCode.REFRESH_TOKEN_REUSED,
    });
    expect(sessionRepo.revokeFamily).toHaveBeenCalledWith('asess_fam_1');
  });

  it('revokes session family on logout', async () => {
    sessionRepo.findByHash.mockResolvedValueOnce({
      id: 'asess_1',
      admin_id: 'adm_01',
      family_id: 'asess_fam_9',
      refresh_hash: 'hash',
      expires_at: new Date(Date.now() + 60_000),
      used_at: null,
      revoked_at: null,
      created_at: new Date(),
    });

    const actor = await authService.logout('art_some_token');
    expect(sessionRepo.revokeFamily).toHaveBeenCalledWith('asess_fam_9');
    expect(actor).toEqual({ adminId: 'adm_01', role: 'super_admin' });
  });

  it('getMe omits password_hash and throws if inactive', async () => {
    const me = await authService.getMe('adm_01');
    expect(me.email).toBe('super@chalobhaage.local');
    expect('password_hash' in me).toBe(false);

    adminRepo.findById.mockResolvedValueOnce({ ...activeAdmin, active: false });
    await expect(authService.getMe('adm_01')).rejects.toBeInstanceOf(AppException);
  });
});
