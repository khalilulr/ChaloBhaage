import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { GuestRepository } from '../../repositories/guest.repository';
import { SessionRepository } from '../../repositories/session.repository';
import { TokenService } from '../../domain/token/token.service';
import { PrismaService } from '../../prisma/prisma.service';
import { generateId } from '../../common/ids/generate-id';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

export interface GuestResponse {
  guest_id: string;
  access_token: string;
  refresh_token: string;
  expires_at: string;
}

export interface GuestResult {
  data: GuestResponse;
  statusCode: number;
}

@Injectable()
export class GuestsService {
  private guestExpiryDays: number;

  constructor(
    private readonly guestRepo: GuestRepository,
    private readonly sessionRepo: SessionRepository,
    private readonly tokenService: TokenService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this.guestExpiryDays = this.config.get<number>('app.guest.expiryDays', 30);
  }

  async createOrReuse(
    deviceId: string,
    idempotencyKey?: string,
    requestHash?: string,
  ): Promise<GuestResult> {
    const scope = 'guests';

    // 1. Check idempotency key if provided
    if (idempotencyKey && requestHash) {
      const existingKey = await this.prisma.idempotencyKey.findUnique({
        where: { key_scope: { key: idempotencyKey, scope } },
      });

      if (existingKey) {
        if (existingKey.requestHash !== requestHash) {
          throw new AppException(
            ErrorCode.IDEMPOTENCY_CONFLICT,
            'Idempotency key was previously used with different request parameters',
          );
        }
        return {
          data: existingKey.response as unknown as GuestResponse,
          statusCode: existingKey.statusCode,
        };
      }
    }

    // 2. Check for existing active guest on this device
    const existingGuest = await this.guestRepo.findActiveByDeviceId(deviceId);

    let result: GuestResult;

    if (existingGuest) {
      // Reuse guest: issue new tokens
      const { raw: refreshToken, hash: refreshHash } = this.tokenService.generateRefreshToken();
      const familyId = generateId.session();

      await this.sessionRepo.create({
        id: familyId,
        familyId,
        subjectId: existingGuest.id,
        subjectType: 'guest',
        refreshHash,
        deviceId,
        expiresAt: existingGuest.expiresAt,
      });

      const accessToken = await this.tokenService.generateAccessToken({
        id: existingGuest.id,
        type: 'guest',
        premium: false,
      });

      result = {
        data: {
          guest_id: existingGuest.id,
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_at: existingGuest.expiresAt.toISOString(),
        },
        statusCode: 200,
      };
    } else {
      // Create new guest
      const guestId = generateId.guest();
      const expiresAt = new Date(Date.now() + this.guestExpiryDays * 24 * 60 * 60 * 1000);
      const { raw: refreshToken, hash: refreshHash } = this.tokenService.generateRefreshToken();
      const familyId = generateId.session();

      await this.prisma.$transaction(async (tx) => {
        await this.guestRepo.create(
          {
            id: guestId,
            deviceId,
            expiresAt,
          },
          tx,
        );

        await this.sessionRepo.create(
          {
            id: familyId,
            familyId,
            subjectId: guestId,
            subjectType: 'guest',
            refreshHash,
            deviceId,
            expiresAt,
          },
          tx,
        );
      });

      const accessToken = await this.tokenService.generateAccessToken({
        id: guestId,
        type: 'guest',
        premium: false,
      });

      result = {
        data: {
          guest_id: guestId,
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_at: expiresAt.toISOString(),
        },
        statusCode: 201,
      };
    }

    // 3. Save idempotency key if provided
    if (idempotencyKey && requestHash) {
      try {
        await this.prisma.idempotencyKey.create({
          data: {
            key: idempotencyKey,
            scope,
            requestHash,
            response: result.data as unknown as Prisma.InputJsonValue,
            statusCode: result.statusCode,
          },
        });
      } catch {
        // Ignored if concurrent write succeeded
      }
    }

    return result;
  }
}
