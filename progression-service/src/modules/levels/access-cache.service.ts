import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { PrismaService } from '../../prisma/prisma.service';

export class VerificationUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerificationUnavailableError';
  }
}

export interface LevelAccessStatus {
  blocked: boolean;
  blockedUntil: Date | null;
  source: 'cache' | 'verification_http';
}

interface VerificationLevelAccessPayload {
  blocked?: unknown;
  levels_available?: unknown;
  blocked_until?: unknown;
}

@Injectable()
export class AccessCacheService {
  private readonly logger = new Logger(AccessCacheService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async updatePremiumCache(
    params: {
      user_id: string;
      premium: boolean;
      premium_until: string | Date | null;
      occurred_at: string | Date;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.prisma;
    const occurredAt =
      params.occurred_at instanceof Date ? params.occurred_at : new Date(params.occurred_at);
    const premiumUntil =
      params.premium_until === null
        ? null
        : params.premium_until instanceof Date
          ? params.premium_until
          : new Date(params.premium_until);

    const affected = await client.$executeRaw`
      INSERT INTO "premium_cache" ("user_id", "premium", "premium_until", "occurred_at", "updated_at")
      VALUES (${params.user_id}, ${params.premium}, ${premiumUntil}, ${occurredAt}, now())
      ON CONFLICT ("user_id") DO UPDATE
      SET "premium" = EXCLUDED."premium",
          "premium_until" = EXCLUDED."premium_until",
          "occurred_at" = EXCLUDED."occurred_at",
          "updated_at" = now()
      WHERE "premium_cache"."occurred_at" <= EXCLUDED."occurred_at"
    `;
    return Number(affected) > 0;
  }

  async isPremium(
    userId: string,
    tx?: Prisma.TransactionClient,
    now = new Date(),
  ): Promise<boolean> {
    const client = tx ?? this.prisma;
    const row = await client.premiumCache.findUnique({ where: { user_id: userId } });
    if (!row || !row.premium) {
      return false;
    }
    if (row.premium_until && row.premium_until.getTime() <= now.getTime()) {
      return false;
    }
    return true;
  }

  async updateLevelsBlockCache(
    params: {
      user_id: string;
      blocked: boolean;
      blocked_until: string | Date | null;
      occurred_at: string | Date;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.prisma;
    const occurredAt =
      params.occurred_at instanceof Date ? params.occurred_at : new Date(params.occurred_at);
    const blockedUntil =
      params.blocked_until === null
        ? null
        : params.blocked_until instanceof Date
          ? params.blocked_until
          : new Date(params.blocked_until);

    const affected = await client.$executeRaw`
      INSERT INTO "levels_block_cache" ("user_id", "blocked", "blocked_until", "occurred_at", "updated_at")
      VALUES (${params.user_id}, ${params.blocked}, ${blockedUntil}, ${occurredAt}, now())
      ON CONFLICT ("user_id") DO UPDATE
      SET "blocked" = EXCLUDED."blocked",
          "blocked_until" = EXCLUDED."blocked_until",
          "occurred_at" = EXCLUDED."occurred_at",
          "updated_at" = now()
      WHERE "levels_block_cache"."occurred_at" <= EXCLUDED."occurred_at"
    `;
    return Number(affected) > 0;
  }

  async checkLevelAccess(
    userId: string,
    tx?: Prisma.TransactionClient,
    now = new Date(),
  ): Promise<LevelAccessStatus> {
    const client = tx ?? this.prisma;
    const cached = await client.levelsBlockCache.findUnique({ where: { user_id: userId } });
    if (cached) {
      const activeBlock =
        cached.blocked &&
        (cached.blocked_until === null || cached.blocked_until.getTime() > now.getTime());
      return {
        blocked: activeBlock,
        blockedUntil: activeBlock ? cached.blocked_until : null,
        source: 'cache',
      };
    }

    const remote = await this.fetchVerificationLevelAccess(userId);
    const seedOccurredAt = new Date(0);
    await client.$executeRaw`
      INSERT INTO "levels_block_cache" ("user_id", "blocked", "blocked_until", "occurred_at", "updated_at")
      VALUES (${userId}, ${remote.blocked}, ${remote.blockedUntil}, ${seedOccurredAt}, now())
      ON CONFLICT ("user_id") DO NOTHING
    `;
    return {
      blocked: remote.blocked,
      blockedUntil: remote.blockedUntil,
      source: 'verification_http',
    };
  }

  private async fetchVerificationLevelAccess(
    userId: string,
  ): Promise<{ blocked: boolean; blockedUntil: Date | null }> {
    const url = `${this.config.verificationServiceUrl}/internal/users/${encodeURIComponent(userId)}/level-access`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Internal-Token': this.config.verificationToken,
        },
        signal: AbortSignal.timeout(this.config.httpClientTimeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn({ user_id: userId, err: msg }, 'Verification level-access HTTP call failed');
      throw new VerificationUnavailableError(`Verification level-access request failed: ${msg}`);
    }

    if (!response.ok) {
      this.logger.warn(
        { user_id: userId, status: response.status },
        'Verification level-access returned non-OK status',
      );
      throw new VerificationUnavailableError(
        `Verification level-access returned HTTP ${response.status}`,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await response.json();
    } catch {
      throw new VerificationUnavailableError('Verification level-access returned invalid JSON');
    }

    const payload = unwrapData<VerificationLevelAccessPayload>(rawBody);
    if (!payload || typeof payload !== 'object') {
      throw new VerificationUnavailableError('Verification level-access payload missing');
    }

    let blocked: boolean;
    if (typeof payload.blocked === 'boolean') {
      blocked = payload.blocked;
    } else if (typeof payload.levels_available === 'boolean') {
      blocked = !payload.levels_available;
    } else {
      throw new VerificationUnavailableError(
        'Verification level-access payload missing blocked/levels_available',
      );
    }

    let blockedUntil: Date | null = null;
    if (typeof payload.blocked_until === 'string' && payload.blocked_until.length > 0) {
      const parsed = new Date(payload.blocked_until);
      if (Number.isNaN(parsed.getTime())) {
        throw new VerificationUnavailableError('Invalid blocked_until timestamp from verification');
      }
      blockedUntil = parsed;
    }

    return { blocked, blockedUntil };
  }
}

function unwrapData<T>(body: unknown): T | null {
  if (body !== null && typeof body === 'object' && 'data' in body) {
    return (body as { data: T }).data;
  }
  return body as T;
}
