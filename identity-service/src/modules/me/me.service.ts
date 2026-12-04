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
      return {
        id: user.id,
        type: 'user',
        display_name: user.displayName,
        email: user.email,
        premium: user.premium,
        created_at: user.createdAt.toISOString(),
      };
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
    data: { display_name?: string },
  ): Promise<UserProfileResponse> {
    if (subject.type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'Guests cannot update user profile');
    }

    const updated = await this.userRepo.updateProfile(subject.id, {
      displayName: data.display_name,
    });

    return {
      id: updated.id,
      type: 'user',
      display_name: updated.displayName,
      email: updated.email,
      premium: updated.premium,
      created_at: updated.createdAt.toISOString(),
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
