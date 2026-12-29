import { ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { PasswordResetSender } from './password-reset-sender.interface';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

describe('AuthService password reset unit tests', () => {
  function makeDeps(overrides?: {
    user?: Record<string, unknown> | null;
    tokenRow?: Record<string, unknown> | null;
  }) {
    const sentEmails: Array<{ email: string; userId: string; resetUrl: string; expiresAt: Date }> =
      [];
    const createdTokens: Array<{ id: string; userId: string; tokenHash: string; expiresAt: Date }> =
      [];
    let consumeResult = true;

    const userRepo = {
      findByEmail: jest.fn().mockResolvedValue(
        overrides && 'user' in overrides
          ? overrides.user
          : {
              id: 'u_01',
              email: 'runner@example.com',
              authProvider: 'email',
              deletedAt: null,
            },
      ),
      findById: jest.fn().mockResolvedValue(
        overrides && 'user' in overrides
          ? overrides.user
          : {
              id: 'u_01',
              email: 'runner@example.com',
              authProvider: 'email',
              deletedAt: null,
            },
      ),
      updatePasswordHash: jest.fn().mockResolvedValue(undefined),
    };

    const resetTokenRepo = {
      create: jest.fn().mockImplementation(async (data) => {
        createdTokens.push(data);
        return data;
      }),
      findByTokenHash: jest.fn().mockImplementation(async (tokenHash: string) => {
        if (overrides && 'tokenRow' in overrides) {
          return overrides.tokenRow;
        }
        return createdTokens.find((t) => t.tokenHash === tokenHash)
          ? {
              ...createdTokens[0],
              usedAt: null,
            }
          : null;
      }),
      consumeValidToken: jest.fn().mockImplementation(async () => consumeResult),
      invalidateUnusedForUser: jest.fn().mockResolvedValue(undefined),
    };

    const sessionRepo = {
      revokeBySubject: jest.fn().mockResolvedValue(undefined),
    };

    const passwordService = {
      validatePolicy: jest.fn().mockImplementation((pw: string) => ({
        valid: pw.length >= 8 && pw.length <= 128,
        errors: pw.length >= 8 ? [] : ['Password must be at least 8 characters long'],
      })),
      hash: jest.fn().mockResolvedValue('argon2-new-hash'),
    };

    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    };

    const config = new ConfigService({
      app: {
        jwt: { refreshTokenTtlDays: 30 },
        passwordReset: {
          ttlMinutes: 30,
          rateLimitMax: 3,
          rateLimitWindowMinutes: 15,
          resetUrlBase: 'http://localhost:3000/reset-password',
        },
      },
    });

    const sender: PasswordResetSender = {
      sendResetEmail: jest.fn().mockImplementation(async (msg) => {
        sentEmails.push(msg);
      }),
    };

    const service = new AuthService(
      userRepo as never,
      {} as never,
      sessionRepo as never,
      {} as never,
      resetTokenRepo as never,
      {} as never,
      passwordService as never,
      {} as never,
      prisma as never,
      config,
      {} as never,
      {} as never,
      sender,
    );

    return {
      service,
      userRepo,
      resetTokenRepo,
      sessionRepo,
      passwordService,
      sentEmails,
      createdTokens,
      setConsumeResult: (val: boolean) => {
        consumeResult = val;
      },
    };
  }

  it('always returns { sent: true } without leaking unknown email accounts', async () => {
    const { service, sentEmails, createdTokens } = makeDeps({ user: null });
    const res = await service.forgotPassword('nobody@example.com');
    expect(res).toEqual({ sent: true });
    expect(sentEmails).toHaveLength(0);
    expect(createdTokens).toHaveLength(0);
  });

  it('issues hashed single-use token, sends reset link, resets password, and revokes sessions', async () => {
    const { service, sentEmails, createdTokens, userRepo, sessionRepo, resetTokenRepo } =
      makeDeps();

    const forgotRes = await service.forgotPassword('Runner@Example.com');
    expect(forgotRes).toEqual({ sent: true });
    expect(sentEmails).toHaveLength(1);
    expect(createdTokens).toHaveLength(1);

    const parsedUrl = new URL(sentEmails[0].resetUrl);
    const rawToken = parsedUrl.searchParams.get('token');
    expect(rawToken).toBeTruthy();
    expect(createdTokens[0].tokenHash).not.toBe(rawToken);

    const resetRes = await service.resetPassword(rawToken!, 'NewStrongPass123!');
    expect(resetRes).toEqual({ reset: true });
    expect(resetTokenRepo.consumeValidToken).toHaveBeenCalledTimes(1);
    expect(userRepo.updatePasswordHash).toHaveBeenCalledWith(
      'u_01',
      'argon2-new-hash',
      expect.anything(),
    );
    expect(sessionRepo.revokeBySubject).toHaveBeenCalledWith('u_01', expect.anything());
  });

  it('rejects expired or already-used reset tokens with INVALID_RESET_TOKEN', async () => {
    const expired = makeDeps({
      tokenRow: {
        id: 'prt_1',
        userId: 'u_01',
        tokenHash: 'h',
        expiresAt: new Date(Date.now() - 10_000),
        usedAt: null,
      },
    });
    await expect(
      expired.service.resetPassword('some-token-value-123456', 'ValidPass123!'),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_RESET_TOKEN });

    const used = makeDeps({
      tokenRow: {
        id: 'prt_2',
        userId: 'u_01',
        tokenHash: 'h',
        expiresAt: new Date(Date.now() + 60_000),
        usedAt: new Date(),
      },
    });
    await expect(
      used.service.resetPassword('some-token-value-123456', 'ValidPass123!'),
    ).rejects.toBeInstanceOf(AppException);
  });

  it('rate-limits forgotPassword identically for non-existent emails', async () => {
    const { service } = makeDeps({ user: null });
    for (let i = 0; i < 3; i++) {
      await expect(service.forgotPassword('enum@example.com')).resolves.toEqual({ sent: true });
    }
    await expect(service.forgotPassword('enum@example.com')).rejects.toMatchObject({
      code: ErrorCode.RATE_LIMITED,
    });
  });
});
