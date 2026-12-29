import * as crypto from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { UserRepository } from '../../repositories/user.repository';
import { GuestRepository } from '../../repositories/guest.repository';
import { SessionRepository } from '../../repositories/session.repository';
import { MergeRequestRepository } from '../../repositories/merge-request.repository';
import { PasswordResetTokenRepository } from '../../repositories/password-reset-token.repository';
import { TokenService } from '../../domain/token/token.service';
import { PasswordService } from '../../domain/password/password.service';
import { OutboxService } from '../../outbox/outbox.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  APPLE_VERIFIER,
  GOOGLE_VERIFIER,
  ProviderVerifier,
} from '../../domain/providers/provider-verifier.interface';
import { PASSWORD_RESET_SENDER, PasswordResetSender } from './password-reset-sender.interface';
import { checkMergeEligibility } from '../../domain/merge/merge.rules';
import { generateId } from '../../common/ids/generate-id';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { RequestSubject } from '../../common/types/auth.types';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';

interface RateLimitEntry {
  failures: number;
  resetAt: number;
}

export interface AuthResult {
  user_id: string;
  access_token: string;
  refresh_token: string;
  account_status: 'active' | 'pending_deletion';
  scheduled_for: string | null;
  merge?: string;
}

@Injectable()
export class AuthService {
  private readonly refreshTokenTtlDays: number;
  private readonly passwordResetTtlMinutes: number;
  private readonly passwordResetRateLimitMax: number;
  private readonly passwordResetRateLimitWindowMs: number;
  private readonly passwordResetUrlBase: string;
  private readonly rateLimits = new Map<string, RateLimitEntry>();
  private readonly forgotPasswordLimits = new Map<string, RateLimitEntry>();

  constructor(
    private readonly userRepo: UserRepository,
    private readonly guestRepo: GuestRepository,
    private readonly sessionRepo: SessionRepository,
    private readonly mergeRequestRepo: MergeRequestRepository,
    private readonly resetTokenRepo: PasswordResetTokenRepository,
    private readonly tokenService: TokenService,
    private readonly passwordService: PasswordService,
    private readonly outboxService: OutboxService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(GOOGLE_VERIFIER) private readonly googleVerifier: ProviderVerifier,
    @Inject(APPLE_VERIFIER) private readonly appleVerifier: ProviderVerifier,
    @Inject(PASSWORD_RESET_SENDER) private readonly passwordResetSender: PasswordResetSender,
  ) {
    this.refreshTokenTtlDays = this.config.get<number>('app.jwt.refreshTokenTtlDays', 30);
    this.passwordResetTtlMinutes = this.config.get<number>('app.passwordReset.ttlMinutes', 30);
    this.passwordResetRateLimitMax = this.config.get<number>('app.passwordReset.rateLimitMax', 5);
    this.passwordResetRateLimitWindowMs =
      this.config.get<number>('app.passwordReset.rateLimitWindowMinutes', 15) * 60 * 1000;
    this.passwordResetUrlBase = this.config.get<string>(
      'app.passwordReset.resetUrlBase',
      'http://localhost:3000/reset-password',
    );
  }

  /**
   * User registration with Google, Apple, or Email.
   */
  async signup(
    dto: SignupDto,
    subject: RequestSubject | null,
    traceId?: string,
    idempotencyKey?: string,
    requestHash?: string,
  ): Promise<AuthResult> {
    const scope = 'signup';

    // 1. Check idempotency if key provided
    if (idempotencyKey && requestHash) {
      const existing = await this.prisma.idempotencyKey.findUnique({
        where: { key_scope: { key: idempotencyKey, scope } },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppException(
            ErrorCode.IDEMPOTENCY_CONFLICT,
            'Idempotency key was previously used with different signup details',
          );
        }
        return existing.response as unknown as AuthResult;
      }
    }

    let email: string | null = null;
    let emailVerified = false;
    let displayName = dto.display_name || '';
    let providerSub: string | null = null;
    let passwordHash: string | null = null;

    // 2. Provider-specific verification
    if (dto.provider === 'email') {
      if (!dto.email || !dto.password || !dto.display_name) {
        throw new AppException(
          ErrorCode.VALIDATION_FAILED,
          'Email, password, and display_name are required for email signup',
        );
      }
      email = dto.email.toLowerCase();
      displayName = dto.display_name;

      const policy = this.passwordService.validatePolicy(dto.password);
      if (!policy.valid) {
        throw new AppException(ErrorCode.VALIDATION_FAILED, policy.errors.join('; '));
      }

      passwordHash = await this.passwordService.hash(dto.password);
    } else if (dto.provider === 'google') {
      if (!dto.id_token) {
        throw new AppException(
          ErrorCode.VALIDATION_FAILED,
          'id_token is required for Google signup',
        );
      }
      const verified = await this.googleVerifier.verify(dto.id_token);
      providerSub = verified.providerSub;
      email = verified.email;
      emailVerified = verified.emailVerified;
      displayName = dto.display_name || verified.displayName || 'Google User';
    } else if (dto.provider === 'apple') {
      if (!dto.id_token) {
        throw new AppException(
          ErrorCode.VALIDATION_FAILED,
          'id_token is required for Apple signup',
        );
      }
      const verified = await this.appleVerifier.verify(dto.id_token);
      providerSub = verified.providerSub;
      email = verified.email;
      emailVerified = verified.emailVerified;
      displayName = dto.display_name || 'Apple User';
    } else {
      throw new AppException(ErrorCode.VALIDATION_FAILED, `Unsupported provider: ${dto.provider}`);
    }

    // 3. Check merge eligibility if requested
    if (dto.merge_guest_id) {
      const guest = await this.guestRepo.findById(dto.merge_guest_id);
      const check = checkMergeEligibility(guest, subject?.id, subject?.type);
      if (!check.eligible) {
        throw new AppException(check.code, check.message);
      }
    }

    // 4. Atomic user creation + outbox + optional merge
    const userId = generateId.user();
    const familyId = generateId.session();
    const { raw: refreshToken, hash: refreshHash } = this.tokenService.generateRefreshToken();
    const sessionExpiresAt = new Date(Date.now() + this.refreshTokenTtlDays * 24 * 60 * 60 * 1000);

    let mergeQueued = false;

    try {
      await this.prisma.$transaction(async (tx) => {
        // Check email uniqueness if email is present
        if (email) {
          const existingEmail = await this.userRepo.findByEmail(email, tx);
          if (existingEmail) {
            throw new AppException(
              ErrorCode.EMAIL_TAKEN,
              'An account with this email already exists',
            );
          }
        }

        // Check provider_sub uniqueness if OAuth
        if (providerSub) {
          const existingProvider = await this.userRepo.findByProviderSub(
            dto.provider,
            providerSub,
            tx,
          );
          if (existingProvider) {
            throw new AppException(
              ErrorCode.EMAIL_TAKEN,
              `An account is already linked to this ${dto.provider} account`,
            );
          }
        }

        // Create user
        await this.userRepo.create(
          {
            id: userId,
            email,
            emailVerified,
            displayName,
            authProvider: dto.provider,
            providerSub,
            passwordHash,
            premium: false,
          },
          tx,
        );

        // Write account.created outbox event
        await this.outboxService.writeEvent(tx, {
          topic: 'account.created',
          payload: {
            user_id: userId,
            provider: dto.provider,
          },
          traceId,
        });

        // Handle guest merge inside the same transaction
        if (dto.merge_guest_id) {
          const mergeId = generateId.merge();
          await this.guestRepo.markMerged(dto.merge_guest_id, userId, tx);
          await this.mergeRequestRepo.create(
            {
              id: mergeId,
              guestId: dto.merge_guest_id,
              userId,
            },
            tx,
          );

          // Write account.merged outbox event
          await this.outboxService.writeEvent(tx, {
            topic: 'account.merged',
            payload: {
              merge_id: mergeId,
              guest_id: dto.merge_guest_id,
              user_id: userId,
            },
            traceId,
          });

          mergeQueued = true;
        }

        // Create initial session
        await this.sessionRepo.create(
          {
            id: familyId,
            familyId,
            subjectId: userId,
            subjectType: 'user',
            refreshHash,
            expiresAt: sessionExpiresAt,
          },
          tx,
        );
      });
    } catch (err: unknown) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new AppException(ErrorCode.EMAIL_TAKEN, 'An account with this email already exists');
      }
      throw err;
    }

    const accessToken = await this.tokenService.generateAccessToken({
      id: userId,
      type: 'user',
      premium: false,
    });

    const result: AuthResult = {
      user_id: userId,
      access_token: accessToken,
      refresh_token: refreshToken,
      account_status: 'active',
      scheduled_for: null,
      ...(mergeQueued ? { merge: 'queued' } : {}),
    };

    // Store idempotency key
    if (idempotencyKey && requestHash) {
      try {
        await this.prisma.idempotencyKey.create({
          data: {
            key: idempotencyKey,
            scope,
            requestHash,
            response: result as unknown as Prisma.InputJsonValue,
            statusCode: 201,
          },
        });
      } catch {
        // Ignored
      }
    }

    return result;
  }

  /**
   * User login with Email, Google, or Apple, with optional guest merge.
   */
  async login(
    dto: LoginDto,
    subject: RequestSubject | null,
    traceId?: string,
  ): Promise<AuthResult> {
    let user;

    if (dto.provider === 'email') {
      if (!dto.email || !dto.password) {
        throw new AppException(ErrorCode.VALIDATION_FAILED, 'Email and password are required');
      }

      const emailNormalized = dto.email.toLowerCase();
      this.checkRateLimit(emailNormalized);

      user = await this.userRepo.findByEmail(emailNormalized);

      if (!user || !user.passwordHash) {
        // Run dummy hash to defend against timing attacks
        await this.passwordService.dummyHash();
        this.recordLoginFailure(emailNormalized);
        throw new AppException(ErrorCode.INVALID_CREDENTIALS, 'Invalid email or password');
      }

      const isPasswordValid = await this.passwordService.verify(dto.password, user.passwordHash);
      if (!isPasswordValid) {
        this.recordLoginFailure(emailNormalized);
        throw new AppException(ErrorCode.INVALID_CREDENTIALS, 'Invalid email or password');
      }

      this.clearLoginFailures(emailNormalized);
    } else if (dto.provider === 'google') {
      if (!dto.id_token) {
        throw new AppException(
          ErrorCode.VALIDATION_FAILED,
          'id_token is required for Google login',
        );
      }
      const verified = await this.googleVerifier.verify(dto.id_token);
      user = await this.userRepo.findByProviderSub('google', verified.providerSub);

      if (!user && verified.email) {
        // Fallback: match by email if verified
        user = await this.userRepo.findByEmail(verified.email);
      }

      if (!user) {
        throw new AppException(
          ErrorCode.INVALID_CREDENTIALS,
          'No account associated with this Google login. Please sign up first.',
        );
      }
    } else if (dto.provider === 'apple') {
      if (!dto.id_token) {
        throw new AppException(ErrorCode.VALIDATION_FAILED, 'id_token is required for Apple login');
      }
      const verified = await this.appleVerifier.verify(dto.id_token);
      user = await this.userRepo.findByProviderSub('apple', verified.providerSub);

      if (!user && verified.email) {
        user = await this.userRepo.findByEmail(verified.email);
      }

      if (!user) {
        throw new AppException(
          ErrorCode.INVALID_CREDENTIALS,
          'No account associated with this Apple login. Please sign up first.',
        );
      }
    } else {
      throw new AppException(ErrorCode.VALIDATION_FAILED, `Unsupported provider: ${dto.provider}`);
    }

    // Handle optional merge on login
    let mergeQueued = false;
    if (dto.merge_guest_id) {
      const guest = await this.guestRepo.findById(dto.merge_guest_id);
      const check = checkMergeEligibility(guest, subject?.id, subject?.type);
      if (!check.eligible) {
        throw new AppException(check.code, check.message);
      }

      await this.prisma.$transaction(async (tx) => {
        const mergeId = generateId.merge();
        await this.guestRepo.markMerged(dto.merge_guest_id!, user.id, tx);
        await this.mergeRequestRepo.create(
          {
            id: mergeId,
            guestId: dto.merge_guest_id!,
            userId: user.id,
          },
          tx,
        );

        await this.outboxService.writeEvent(tx, {
          topic: 'account.merged',
          payload: {
            merge_id: mergeId,
            guest_id: dto.merge_guest_id,
            user_id: user.id,
          },
          traceId,
        });

        mergeQueued = true;
      });
    }

    // Create session and issue tokens
    const familyId = generateId.session();
    const { raw: refreshToken, hash: refreshHash } = this.tokenService.generateRefreshToken();
    const sessionExpiresAt = new Date(Date.now() + this.refreshTokenTtlDays * 24 * 60 * 60 * 1000);

    await this.sessionRepo.create({
      id: familyId,
      familyId,
      subjectId: user.id,
      subjectType: 'user',
      refreshHash,
      expiresAt: sessionExpiresAt,
    });

    const accessToken = await this.tokenService.generateAccessToken({
      id: user.id,
      type: 'user',
      premium: user.premium,
    });

    return {
      user_id: user.id,
      access_token: accessToken,
      refresh_token: refreshToken,
      account_status: user.deletionScheduledFor ? 'pending_deletion' : 'active',
      scheduled_for: user.deletionScheduledFor ? user.deletionScheduledFor.toISOString() : null,
      ...(mergeQueued ? { merge: 'queued' } : {}),
    };
  }

  /**
   * Refresh token rotation with reuse detection.
   */
  async refresh(refreshToken: string): Promise<{ access_token: string; refresh_token: string }> {
    if (!refreshToken) {
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Missing refresh token');
    }

    const hash = this.tokenService.hashRefreshToken(refreshToken);
    const validSession = await this.sessionRepo.findValidByHash(hash);

    if (!validSession) {
      // Check if this was a previously used refresh token (token reuse attack)
      const usedSession = await this.sessionRepo.findUsedByHash(hash);
      if (usedSession) {
        // Revoke entire session family immediately
        await this.sessionRepo.revokeFamily(usedSession.familyId);
        throw new AppException(
          ErrorCode.REFRESH_TOKEN_REUSED,
          'Refresh token was already used. Session family has been revoked.',
        );
      }

      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Invalid or expired refresh token');
    }

    // Mark current session as rotated
    await this.sessionRepo.markUsed(validSession.id);

    let premium = false;
    let expiresAt: Date;

    if (validSession.subjectType === 'user') {
      const user = await this.userRepo.findById(validSession.subjectId);
      if (!user) {
        throw new AppException(ErrorCode.UNAUTHENTICATED, 'User account no longer active');
      }
      premium = user.premium;
      expiresAt = new Date(Date.now() + this.refreshTokenTtlDays * 24 * 60 * 60 * 1000);
    } else {
      const guest = await this.guestRepo.findById(validSession.subjectId);
      if (!guest || guest.status !== 'active') {
        throw new AppException(ErrorCode.UNAUTHENTICATED, 'Guest session is expired or merged');
      }
      premium = false;
      expiresAt = guest.expiresAt;
    }

    // Issue new refresh token within the same session family
    const { raw: newRefreshToken, hash: newRefreshHash } = this.tokenService.generateRefreshToken();
    const newSessionId = generateId.session();

    await this.sessionRepo.create({
      id: newSessionId,
      familyId: validSession.familyId,
      subjectId: validSession.subjectId,
      subjectType: validSession.subjectType as 'guest' | 'user',
      refreshHash: newRefreshHash,
      deviceId: validSession.deviceId,
      expiresAt,
    });

    const accessToken = await this.tokenService.generateAccessToken({
      id: validSession.subjectId,
      type: validSession.subjectType as 'guest' | 'user',
      premium,
    });

    return {
      access_token: accessToken,
      refresh_token: newRefreshToken,
    };
  }

  /**
   * Revokes the session family associated with the refresh token.
   */
  async logout(refreshToken: string): Promise<void> {
    if (!refreshToken) return;
    const hash = this.tokenService.hashRefreshToken(refreshToken);
    const session = await this.sessionRepo.findByHash(hash);
    if (session) {
      await this.sessionRepo.revokeFamily(session.familyId);
    }
  }

  /**
   * Issues a single-use password reset token if an email user exists, always returning { sent: true }
   * to prevent account enumeration. Rate limited per normalized email address.
   */
  async forgotPassword(email: string): Promise<{ sent: true }> {
    const normalizedEmail = email.trim().toLowerCase();
    this.enforceForgotPasswordRateLimit(normalizedEmail);

    const user = await this.userRepo.findByEmail(normalizedEmail);
    if (user && user.authProvider === 'email') {
      const rawToken = crypto.randomBytes(32).toString('base64url');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.passwordResetTtlMinutes * 60 * 1000);

      await this.prisma.$transaction(async (tx) => {
        await this.resetTokenRepo.invalidateUnusedForUser(user.id, now, tx);
        await this.resetTokenRepo.create(
          {
            id: generateId.passwordReset(),
            userId: user.id,
            tokenHash,
            expiresAt,
          },
          tx,
        );
      });

      const separator = this.passwordResetUrlBase.includes('?') ? '&' : '?';
      const resetUrl = `${this.passwordResetUrlBase}${separator}token=${encodeURIComponent(rawToken)}`;
      await this.passwordResetSender.sendResetEmail({
        email: normalizedEmail,
        userId: user.id,
        resetUrl,
        expiresAt,
      });
    }

    return { sent: true };
  }

  /**
   * Consumes a valid single-use reset token, updates password hash, and revokes all user sessions.
   */
  async resetPassword(token: string, newPassword: string): Promise<{ reset: true }> {
    const policy = this.passwordService.validatePolicy(newPassword);
    if (!policy.valid) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, policy.errors.join('; '));
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const now = new Date();
    const record = await this.resetTokenRepo.findByTokenHash(tokenHash);
    if (!record || record.usedAt !== null || record.expiresAt.getTime() <= now.getTime()) {
      throw new AppException(
        ErrorCode.INVALID_RESET_TOKEN,
        'Password reset token is invalid or expired',
      );
    }

    const user = await this.userRepo.findById(record.userId);
    if (!user) {
      throw new AppException(
        ErrorCode.INVALID_RESET_TOKEN,
        'Password reset token is invalid or expired',
      );
    }

    const newHash = await this.passwordService.hash(newPassword);

    await this.prisma.$transaction(async (tx) => {
      const consumed = await this.resetTokenRepo.consumeValidToken(record.id, now, tx);
      if (!consumed) {
        throw new AppException(
          ErrorCode.INVALID_RESET_TOKEN,
          'Password reset token has already been used or expired',
        );
      }
      await this.resetTokenRepo.invalidateUnusedForUser(user.id, now, tx);
      await this.userRepo.updatePasswordHash(user.id, newHash, tx);
      await this.sessionRepo.revokeBySubject(user.id, tx);
    });

    return { reset: true };
  }

  private enforceForgotPasswordRateLimit(normalizedEmail: string): void {
    const now = Date.now();
    const entry = this.forgotPasswordLimits.get(normalizedEmail);
    if (!entry || now > entry.resetAt) {
      this.forgotPasswordLimits.set(normalizedEmail, {
        failures: 1,
        resetAt: now + this.passwordResetRateLimitWindowMs,
      });
      return;
    }

    if (entry.failures >= this.passwordResetRateLimitMax) {
      throw new AppException(
        ErrorCode.RATE_LIMITED,
        'Too many password reset requests. Please try again later.',
      );
    }

    entry.failures += 1;
  }

  // ── In-memory rate limiting helpers ──────────────────────────────────────────
  private checkRateLimit(key: string): void {
    const entry = this.rateLimits.get(key);
    if (!entry) return;

    if (Date.now() > entry.resetAt) {
      this.rateLimits.delete(key);
      return;
    }

    if (entry.failures >= 5) {
      throw new AppException(
        ErrorCode.RATE_LIMITED,
        'Too many failed login attempts. Please try again in 15 minutes.',
      );
    }
  }

  private recordLoginFailure(key: string): void {
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const entry = this.rateLimits.get(key);

    if (!entry || now > entry.resetAt) {
      this.rateLimits.set(key, { failures: 1, resetAt: now + windowMs });
    } else {
      entry.failures += 1;
    }
  }

  private clearLoginFailures(key: string): void {
    this.rateLimits.delete(key);
  }
}
