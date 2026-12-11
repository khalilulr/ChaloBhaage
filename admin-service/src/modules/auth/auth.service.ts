import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { generateId } from '../../common/ids/generate-id';
import { AdminRole } from '../../common/types/admin.types';
import { PasswordService } from '../../domain/password/password.service';
import { TokenService } from '../../domain/token/token.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AdminRepository, PublicAdminRecord } from '../../repositories/admin.repository';
import { AdminSessionRepository } from '../../repositories/admin-session.repository';

interface LockoutEntry {
  failures: number;
  resetAt: number;
}

export interface AdminLoginResult {
  admin: {
    id: string;
    email: string;
    role: AdminRole;
  };
  access_token: string;
  refresh_token: string;
}

const MAX_FAILURES = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000;

@Injectable()
export class AuthService {
  private readonly lockouts = new Map<string, LockoutEntry>();
  private nowFn: () => number = () => Date.now();

  constructor(
    private readonly adminRepo: AdminRepository,
    private readonly sessionRepo: AdminSessionRepository,
    private readonly passwordService: PasswordService,
    private readonly tokenService: TokenService,
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
  ) {}

  setNowProvider(fn: () => number): void {
    this.nowFn = fn;
  }

  async login(emailInput: string, password: string): Promise<AdminLoginResult> {
    const email = emailInput.trim().toLowerCase();
    this.assertNotLocked(email);

    const admin = await this.adminRepo.findByEmail(email);
    if (!admin) {
      await this.passwordService.dummyHash();
      this.recordFailure(email);
      throw new AppException(ErrorCode.INVALID_CREDENTIALS, 'Invalid email or password');
    }

    const valid = await this.passwordService.verify(password, admin.password_hash);
    if (!valid) {
      this.recordFailure(email);
      throw new AppException(ErrorCode.INVALID_CREDENTIALS, 'Invalid email or password');
    }

    if (!admin.active) {
      throw new AppException(ErrorCode.ACCOUNT_DISABLED, 'Admin account is deactivated');
    }

    this.clearFailures(email);

    const now = new Date(this.nowFn());
    const familyId = generateId.session();
    const sessionId = generateId.session();
    const { raw: refreshToken, hash: refreshHash } = this.tokenService.generateRefreshToken();
    const expiresAt = new Date(
      this.nowFn() + this.config.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
    );

    await this.txHelper.runInTransaction(async (tx) => {
      await this.adminRepo.updateLastLogin(admin.id, now, tx);
      await this.sessionRepo.create(
        {
          id: sessionId,
          adminId: admin.id,
          familyId,
          refreshHash,
          expiresAt,
        },
        tx,
      );
    });

    const accessToken = await this.tokenService.generateAccessToken({
      sub: admin.id,
      role: admin.role,
    });

    return {
      admin: {
        id: admin.id,
        email: admin.email,
        role: admin.role,
      },
      access_token: accessToken,
      refresh_token: refreshToken,
    };
  }

  async refresh(refreshToken: string): Promise<{ access_token: string; refresh_token: string }> {
    if (!refreshToken) {
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Missing refresh token');
    }

    const hash = this.tokenService.hashRefreshToken(refreshToken);
    const validSession = await this.sessionRepo.findValidByHash(hash);

    if (!validSession) {
      const usedSession = await this.sessionRepo.findUsedByHash(hash);
      if (usedSession) {
        await this.sessionRepo.revokeFamily(usedSession.family_id);
        throw new AppException(
          ErrorCode.REFRESH_TOKEN_REUSED,
          'Refresh token was already used. Session family has been revoked.',
        );
      }
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Invalid or expired refresh token');
    }

    const { raw: newRefreshToken, hash: newRefreshHash } = this.tokenService.generateRefreshToken();
    const newSessionId = generateId.session();
    const expiresAt = new Date(
      this.nowFn() + this.config.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
    );

    const admin = await this.txHelper.runInTransaction(async (tx) => {
      const claimed = await this.sessionRepo.markUsedIfUnused(validSession.id, tx);
      if (!claimed) {
        await this.sessionRepo.revokeFamily(validSession.family_id, tx);
        throw new AppException(
          ErrorCode.REFRESH_TOKEN_REUSED,
          'Refresh token was already used. Session family has been revoked.',
        );
      }

      const found = await this.adminRepo.findById(validSession.admin_id, tx);
      if (!found || !found.active) {
        await this.sessionRepo.revokeFamily(validSession.family_id, tx);
        throw new AppException(ErrorCode.UNAUTHENTICATED, 'Admin account is no longer active');
      }

      await this.sessionRepo.create(
        {
          id: newSessionId,
          adminId: found.id,
          familyId: validSession.family_id,
          refreshHash: newRefreshHash,
          expiresAt,
        },
        tx,
      );

      return found;
    });

    const accessToken = await this.tokenService.generateAccessToken({
      sub: admin.id,
      role: admin.role,
    });

    return {
      access_token: accessToken,
      refresh_token: newRefreshToken,
    };
  }

  async logout(refreshToken: string): Promise<{ adminId: string; role: AdminRole } | null> {
    if (!refreshToken) {
      return null;
    }
    const hash = this.tokenService.hashRefreshToken(refreshToken);
    const session = await this.sessionRepo.findByHash(hash);
    if (!session) {
      return null;
    }
    await this.sessionRepo.revokeFamily(session.family_id);
    const admin = await this.adminRepo.findById(session.admin_id);
    if (!admin) {
      return null;
    }
    return { adminId: admin.id, role: admin.role };
  }

  async getMe(adminId: string): Promise<PublicAdminRecord> {
    const admin = await this.adminRepo.findById(adminId);
    if (!admin || !admin.active) {
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Admin account is inactive or missing');
    }
    return {
      id: admin.id,
      email: admin.email,
      role: admin.role,
      active: admin.active,
      last_login_at: admin.last_login_at,
      created_at: admin.created_at,
      updated_at: admin.updated_at,
    };
  }

  private assertNotLocked(email: string): void {
    const entry = this.lockouts.get(email);
    if (!entry) return;

    if (this.nowFn() > entry.resetAt) {
      this.lockouts.delete(email);
      return;
    }

    if (entry.failures >= MAX_FAILURES) {
      throw new AppException(
        ErrorCode.RATE_LIMITED,
        'Too many failed login attempts. Account locked for 15 minutes.',
      );
    }
  }

  private recordFailure(email: string): void {
    const now = this.nowFn();
    const entry = this.lockouts.get(email);
    if (!entry || now > entry.resetAt) {
      this.lockouts.set(email, { failures: 1, resetAt: now + LOCK_WINDOW_MS });
    } else {
      entry.failures += 1;
    }
  }

  private clearFailures(email: string): void {
    this.lockouts.delete(email);
  }
}
