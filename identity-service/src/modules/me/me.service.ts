import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, User } from '@prisma/client';
import { UserRepository } from '../../repositories/user.repository';
import { GuestRepository } from '../../repositories/guest.repository';
import { MergeRequestRepository } from '../../repositories/merge-request.repository';
import { TokenService } from '../../domain/token/token.service';
import { checkMergeEligibility } from '../../domain/merge/merge.rules';
import { OutboxService } from '../../outbox/outbox.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RequestSubject } from '../../common/types/auth.types';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { generateId } from '../../common/ids/generate-id';
import { MergeGuestDto } from './dto/merge-guest.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';

export interface UserConsentsResponse {
  terms_accepted_at: string | null;
  gps_processing: boolean;
  area_ranks: boolean;
  marketing: boolean;
}

export interface UserProfileResponse {
  id: string;
  type: 'user';
  display_name: string;
  avatar_url: string | null;
  email: string | null;
  premium: boolean;
  height_cm: number | null;
  height_unit: 'cm' | 'ft' | null;
  birth_year: number | null;
  consents: UserConsentsResponse;
  account_status: 'active' | 'pending_deletion';
  scheduled_for: string | null;
  created_at: string;
}

export interface InternalPublicUserDto {
  id: string;
  display_name: string;
  avatar_url: string | null;
  premium: boolean;
  consent_area_ranks: boolean;
}

export interface GuestProfileResponse {
  id: string;
  type: 'guest';
  expires_at: string;
}

export type ProfileResponse = UserProfileResponse | GuestProfileResponse;

function formatUserProfile(user: User): UserProfileResponse {
  return {
    id: user.id,
    type: 'user',
    display_name: user.displayName,
    avatar_url: user.avatarUrl ?? null,
    email: user.email,
    premium: user.premium,
    height_cm: user.heightCm ?? null,
    height_unit: (user.heightUnit as 'cm' | 'ft' | null) ?? null,
    birth_year: user.birthYear ?? null,
    consents: {
      terms_accepted_at: user.termsAcceptedAt ? user.termsAcceptedAt.toISOString() : null,
      gps_processing: user.consentGpsProcessing,
      area_ranks: user.consentAreaRanks,
      marketing: user.consentMarketing,
    },
    account_status: user.deletionScheduledFor ? 'pending_deletion' : 'active',
    scheduled_for: user.deletionScheduledFor ? user.deletionScheduledFor.toISOString() : null,
    created_at: user.createdAt.toISOString(),
  };
}

@Injectable()
export class MeService {
  private deletionGraceDays: number;

  constructor(
    private readonly userRepo: UserRepository,
    private readonly guestRepo: GuestRepository,
    private readonly mergeRequestRepo: MergeRequestRepository,
    private readonly tokenService: TokenService,
    private readonly outboxService: OutboxService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this.deletionGraceDays = this.config.get<number>('app.deletion.graceDays', 7);
  }

  async getProfile(subject: RequestSubject): Promise<ProfileResponse> {
    if (subject.type === 'user') {
      const user = await this.userRepo.findById(subject.id);
      if (!user) {
        throw new AppException(ErrorCode.NOT_FOUND, 'User account not found');
      }
      return formatUserProfile(user);
    } else {
      const guest = await this.guestRepo.findById(subject.id);
      if (!guest || guest.status !== 'active') {
        throw new AppException(ErrorCode.GUEST_NOT_FOUND, 'Guest account not found or expired');
      }
      return {
        id: guest.id,
        type: 'guest',
        expires_at: guest.expiresAt.toISOString(),
      };
    }
  }

  async updateProfile(
    subject: RequestSubject,
    dto: UpdateProfileDto,
  ): Promise<UserProfileResponse> {
    if (subject.type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'Guests cannot update user profile');
    }

    const currentYear = new Date().getUTCFullYear();
    if (dto.birth_year !== undefined && (dto.birth_year < 1900 || dto.birth_year > currentYear)) {
      throw new AppException(
        ErrorCode.VALIDATION_FAILED,
        `birth_year must be between 1900 and ${currentYear}`,
      );
    }

    let termsAcceptedAt: Date | undefined;
    if (dto.consents?.terms_accepted_at !== undefined) {
      termsAcceptedAt = new Date(dto.consents.terms_accepted_at);
      if (Number.isNaN(termsAcceptedAt.getTime())) {
        throw new AppException(
          ErrorCode.VALIDATION_FAILED,
          'consents.terms_accepted_at must be a valid ISO-8601 date-time',
        );
      }
    }

    const updated = await this.userRepo.updateProfile(subject.id, {
      displayName: dto.display_name,
      avatarUrl: dto.avatar_url,
      heightCm: dto.height_cm,
      heightUnit: dto.height_unit,
      birthYear: dto.birth_year,
      termsAcceptedAt,
      consentGpsProcessing: dto.consents?.gps_processing,
      consentAreaRanks: dto.consents?.area_ranks ?? dto.consent_area_ranks,
      consentMarketing: dto.consents?.marketing,
    });

    return formatUserProfile(updated);
  }

  async getPublicProfilesByIds(ids: string[]): Promise<InternalPublicUserDto[]> {
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, 200);
    const rows = await this.userRepo.findPublicProfilesByIds(uniqueIds);
    return rows.map((u) => ({
      id: u.id,
      display_name: u.displayName,
      avatar_url: u.avatarUrl ?? null,
      premium: u.premium,
      consent_area_ranks: u.consentAreaRanks,
    }));
  }

  async updateAreaConsentInternal(
    userId: string,
    consentAreaRanks: boolean,
  ): Promise<InternalPublicUserDto> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new AppException(ErrorCode.NOT_FOUND, 'User account not found');
    }
    const updated = await this.userRepo.updateProfile(userId, { consentAreaRanks });
    return {
      id: updated.id,
      display_name: updated.displayName,
      avatar_url: updated.avatarUrl ?? null,
      premium: updated.premium,
      consent_area_ranks: updated.consentAreaRanks,
    };
  }

  async deleteAccount(
    subject: RequestSubject,
  ): Promise<{ status: 'pending_deletion'; scheduled_for: string }> {
    if (subject.type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'Guests cannot request account deletion');
    }

    const user = await this.userRepo.findById(subject.id);
    if (!user) {
      throw new AppException(ErrorCode.NOT_FOUND, 'User account not found');
    }

    const scheduledFor =
      user.deletionScheduledFor ??
      new Date(Date.now() + this.deletionGraceDays * 24 * 60 * 60 * 1000);

    if (!user.deletionScheduledFor) {
      await this.userRepo.scheduleDeletion(subject.id, scheduledFor);
    }

    return {
      status: 'pending_deletion',
      scheduled_for: scheduledFor.toISOString(),
    };
  }

  async cancelDeletion(subject: RequestSubject): Promise<{ status: 'active' }> {
    if (subject.type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'Guests cannot cancel account deletion');
    }

    const user = await this.userRepo.findById(subject.id);
    if (!user) {
      throw new AppException(ErrorCode.NOT_FOUND, 'User account not found');
    }

    if (user.deletionScheduledFor !== null) {
      await this.userRepo.cancelDeletion(subject.id);
    }

    return { status: 'active' };
  }

  async mergeGuest(
    subject: RequestSubject,
    dto: MergeGuestDto,
    traceId?: string,
    idempotencyKey?: string,
    requestHash?: string,
  ): Promise<{ merge: 'queued' }> {
    if (subject.type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'Guests cannot merge accounts');
    }

    const scope = `merge-guest:${subject.id}`;
    if (idempotencyKey && requestHash) {
      const existing = await this.prisma.idempotencyKey.findUnique({
        where: { key_scope: { key: idempotencyKey, scope } },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppException(
            ErrorCode.IDEMPOTENCY_CONFLICT,
            'Idempotency key was previously used with different merge parameters',
          );
        }
        return existing.response as unknown as { merge: 'queued' };
      }
    }

    const user = await this.userRepo.findById(subject.id);
    if (!user) {
      throw new AppException(ErrorCode.NOT_FOUND, 'User account not found');
    }

    let guestTokenPayload: { sub: string; sub_type: string };
    try {
      guestTokenPayload = await this.tokenService.verifyAccessToken(dto.guest_access_token);
    } catch {
      throw new AppException(
        ErrorCode.GUEST_TOKEN_MISMATCH,
        'Invalid or expired guest access token',
      );
    }

    const guest = await this.guestRepo.findById(dto.guest_id);
    const result: { merge: 'queued' } = { merge: 'queued' };

    // Repeat call by the same target user holding the matching guest token is idempotent
    const sameUserRepeat =
      guest !== null &&
      guestTokenPayload.sub_type === 'guest' &&
      guestTokenPayload.sub === guest.id &&
      guest.status === 'merged' &&
      guest.mergedInto === subject.id;

    if (!sameUserRepeat) {
      const check = checkMergeEligibility(guest, guestTokenPayload.sub, guestTokenPayload.sub_type);
      if (!check.eligible) {
        throw new AppException(check.code, check.message);
      }

      await this.prisma.$transaction(async (tx) => {
        const claimed = await this.guestRepo.markMergedIfActive(dto.guest_id, subject.id, tx);
        if (!claimed) {
          const current = await this.guestRepo.findById(dto.guest_id, tx);
          if (current?.status === 'merged' && current.mergedInto === subject.id) {
            return;
          }
          throw new AppException(
            ErrorCode.GUEST_ALREADY_MERGED,
            'Guest account has already been merged into an account',
          );
        }

        const mergeId = generateId.merge();
        await this.mergeRequestRepo.create(
          {
            id: mergeId,
            guestId: dto.guest_id,
            userId: subject.id,
          },
          tx,
        );

        await this.outboxService.writeEvent(tx, {
          topic: 'account.merged',
          payload: {
            merge_id: mergeId,
            guest_id: dto.guest_id,
            user_id: subject.id,
          },
          traceId,
        });
      });
    }

    if (idempotencyKey && requestHash) {
      try {
        await this.prisma.idempotencyKey.create({
          data: {
            key: idempotencyKey,
            scope,
            requestHash,
            response: result as unknown as Prisma.InputJsonValue,
            statusCode: 202,
          },
        });
      } catch {
        // Ignored if concurrent insert won
      }
    }

    return result;
  }

  async requestExport(
    subject: RequestSubject,
    traceId?: string,
  ): Promise<{ export_id: string; status: string }> {
    if (subject.type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'Guests cannot export account data');
    }

    const exportId = generateId.export();

    await this.prisma.$transaction(async (tx) => {
      await this.outboxService.writeEvent(tx, {
        topic: 'subject.export.requested',
        payload: {
          user_id: subject.id,
          export_id: exportId,
        },
        traceId,
      });
    });

    return {
      export_id: exportId,
      status: 'preparing',
    };
  }
}
