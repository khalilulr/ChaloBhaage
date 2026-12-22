import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserRepository } from '../../repositories/user.repository';
import { GuestRepository } from '../../repositories/guest.repository';
import { SessionRepository } from '../../repositories/session.repository';
import { OutboxService } from '../../outbox/outbox.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RequestSubject } from '../../common/types/auth.types';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { generateId } from '../../common/ids/generate-id';

export interface UserProfileResponse {
  id: string;
  type: 'user';
  display_name: string;
  avatar_url: string | null;
  consent_area_ranks: boolean;
  email: string | null;
  premium: boolean;
  created_at: string;
}

export interface GuestProfileResponse {
  id: string;
  type: 'guest';
  expires_at: string;
}

export type ProfileResponse = UserProfileResponse | GuestProfileResponse;

export interface InternalPublicUserDto {
  id: string;
  display_name: string;
  avatar_url: string | null;
  premium: boolean;
  consent_area_ranks: boolean;
}

function formatUserProfile(user: {
  id: string;
  displayName: string;
  avatarUrl: string | null;
  consentAreaRanks: boolean;
  email: string | null;
  premium: boolean;
  createdAt: Date;
}): UserProfileResponse {
  return {
    id: user.id,
    type: 'user',
    display_name: user.displayName,
    avatar_url: user.avatarUrl ?? null,
    consent_area_ranks: user.consentAreaRanks,
    email: user.email,
    premium: user.premium,
    created_at: user.createdAt.toISOString(),
  };
}

@Injectable()
export class MeService {
  private deletionGraceDays: number;

  constructor(
    private readonly userRepo: UserRepository,
    private readonly guestRepo: GuestRepository,
    private readonly sessionRepo: SessionRepository,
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
    data: { display_name?: string; avatar_url?: string | null; consent_area_ranks?: boolean },
  ): Promise<UserProfileResponse> {
    if (subject.type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'Guests cannot update user profile');
    }

    const updated = await this.userRepo.updateProfile(subject.id, {
      displayName: data.display_name,
      avatarUrl: data.avatar_url,
      consentAreaRanks: data.consent_area_ranks,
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
    traceId?: string,
  ): Promise<{ status: string; completes_within_days: number }> {
    if (subject.type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'Guests cannot request account deletion');
    }

    await this.prisma.$transaction(async (tx) => {
      // 1. Soft delete user
      await this.userRepo.softDelete(subject.id, tx);

      // 2. Revoke all active sessions
      await this.sessionRepo.revokeBySubject(subject.id, tx);

      // 3. Emit subject.deleted event via outbox
      await this.outboxService.writeEvent(tx, {
        topic: 'subject.deleted',
        payload: {
          subject_id: subject.id,
          subject_type: 'user',
        },
        traceId,
      });
    });

    return {
      status: 'deletion_queued',
      completes_within_days: this.deletionGraceDays,
    };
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
