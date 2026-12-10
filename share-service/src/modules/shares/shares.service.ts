import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Readable } from 'stream';
import { AppConfig } from '../../common/config/app.config';
import { RequestSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { generateShareId, generateShareToken } from '../../common/ids/generate-id';
import { MetricsService } from '../../common/metrics/metrics.service';
import {
  CardRenderError,
  InvalidIncludeError,
  InvalidThemeError,
  RenderCardInput,
  ShareIncludeOption,
  ShareKind,
  validateIncludeOptions,
  validateTheme,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityClient, UpstreamUnavailableError } from '../clients/activity.client';
import { RoomClient } from '../clients/room.client';
import {
  buildCardImageKey,
  CARD_STORAGE,
  CardStorage,
  StorageObjectNotFoundError,
  StorageUnavailableError,
} from '../storage/card-storage.interface';
import { CardRendererService } from './card-renderer.service';
import {
  CreateShareDto,
  CreateShareResponseDto,
  ShareListItemDto,
  ShareListResponseDto,
} from './dto/share.dto';
import { buildPublicShareHtml } from './public-html';

const MAX_TOKEN_INSERT_ATTEMPTS = 3;

@Injectable()
export class SharesService {
  private readonly logger = new Logger(SharesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly activityClient: ActivityClient,
    private readonly roomClient: RoomClient,
    private readonly cardRenderer: CardRendererService,
    @Inject(CARD_STORAGE) private readonly cardStorage: CardStorage,
    private readonly metrics: MetricsService,
  ) {}

  async createShare(subject: RequestSubject, dto: CreateShareDto): Promise<CreateShareResponseDto> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    let include: ShareIncludeOption[];
    let theme: 'default';
    try {
      include = validateIncludeOptions(dto.include);
      theme = validateTheme(dto.theme);
    } catch (err) {
      if (err instanceof InvalidIncludeError) {
        throw AppException.validationFailed(err.message, [
          { field: 'include', rule: 'INVALID_INCLUDE', message: err.message },
        ]);
      }
      if (err instanceof InvalidThemeError) {
        throw AppException.validationFailed(err.message, [
          { field: 'theme', rule: 'INVALID_THEME', message: err.message },
        ]);
      }
      throw err;
    }

    const renderInput =
      dto.kind === 'run'
        ? await this.buildRunCardInput(subject.sub, dto.ref_id, include, theme)
        : await this.buildRaceCardInput(subject.sub, dto.ref_id, include, theme);

    let pngBuffer: Buffer;
    try {
      pngBuffer = await this.cardRenderer.render(renderInput);
    } catch (err) {
      if (err instanceof CardRenderError) {
        this.logger.error(
          { err: err.message, kind: dto.kind, ref_id: dto.ref_id },
          'Render failed',
        );
        throw AppException.renderFailed(err.message);
      }
      throw AppException.renderFailed('Failed to render share card.');
    }

    const shareId = generateShareId();
    const imageKey = buildCardImageKey(shareId);

    try {
      await this.cardStorage.put(imageKey, pngBuffer);
    } catch (err) {
      if (err instanceof StorageUnavailableError) {
        throw AppException.storageUnavailable(err.message);
      }
      throw AppException.storageUnavailable();
    }

    let createdToken: string | null = null;
    try {
      for (let attempt = 0; attempt < MAX_TOKEN_INSERT_ATTEMPTS; attempt++) {
        const candidateToken = generateShareToken();
        try {
          await this.prisma.share.create({
            data: {
              id: shareId,
              token: candidateToken,
              owner_id: subject.sub,
              kind: dto.kind,
              ref_id: dto.ref_id,
              include: include as unknown as Prisma.InputJsonValue,
              theme,
              image_key: imageKey,
            },
          });
          createdToken = candidateToken;
          break;
        } catch (err) {
          if (isTokenUniqueViolation(err) && attempt < MAX_TOKEN_INSERT_ATTEMPTS - 1) {
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      await this.cardStorage.delete(imageKey).catch((delErr) => {
        this.logger.warn(
          {
            image_key: imageKey,
            err: delErr instanceof Error ? delErr.message : String(delErr),
          },
          'Failed to clean up card image after DB insert error',
        );
      });
      throw err;
    }

    if (!createdToken) {
      await this.cardStorage.delete(imageKey).catch(() => undefined);
      throw new Error('Failed to allocate unique share token.');
    }

    this.metrics.sharesCreatedTotal.inc({ kind: dto.kind });

    return {
      share_id: shareId,
      url: this.buildShareUrl(createdToken),
      image_url: this.buildImageUrl(createdToken),
    };
  }

  async listOwnShares(subject: RequestSubject): Promise<ShareListResponseDto> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const rows = await this.prisma.share.findMany({
      where: { owner_id: subject.sub, revoked_at: null },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });

    const items: ShareListItemDto[] = rows.map((row) => ({
      share_id: row.id,
      token: row.token,
      kind: row.kind as ShareKind,
      ref_id: row.ref_id,
      include: Array.isArray(row.include) ? (row.include as ShareIncludeOption[]) : [],
      theme: row.theme,
      url: this.buildShareUrl(row.token),
      image_url: this.buildImageUrl(row.token),
      created_at: row.created_at.toISOString(),
    }));

    return { items };
  }

  async revokeShare(id: string, subject: RequestSubject): Promise<void> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const existing = await this.prisma.share.findUnique({ where: { id } });
    if (!existing || existing.owner_id !== subject.sub) {
      throw AppException.notFound('Share');
    }

    if (existing.revoked_at !== null) {
      return;
    }

    try {
      await this.cardStorage.delete(existing.image_key);
    } catch (err) {
      if (err instanceof StorageUnavailableError) {
        throw AppException.storageUnavailable(err.message);
      }
      throw AppException.storageUnavailable();
    }

    await this.prisma.share.updateMany({
      where: { id, owner_id: subject.sub, revoked_at: null },
      data: { revoked_at: new Date() },
    });

    this.metrics.sharesRevokedTotal.inc();
  }

  async getPublicSharePage(token: string): Promise<{ html: string }> {
    const share = await this.prisma.share.findUnique({ where: { token } });
    if (!share || share.revoked_at !== null) {
      throw AppException.notFound('Share');
    }

    const html = buildPublicShareHtml({
      kind: share.kind as ShareKind,
      pageUrl: this.buildShareUrl(share.token),
      imageUrl: this.buildImageUrl(share.token),
    });

    return { html };
  }

  async getPublicShareImageStream(token: string): Promise<{ stream: Readable }> {
    const share = await this.prisma.share.findUnique({ where: { token } });
    if (!share || share.revoked_at !== null) {
      throw AppException.notFound('Share');
    }

    try {
      const stream = await this.cardStorage.getStream(share.image_key);
      return { stream };
    } catch (err) {
      if (err instanceof StorageObjectNotFoundError) {
        throw AppException.notFound('Share image');
      }
      if (err instanceof StorageUnavailableError) {
        throw AppException.storageUnavailable(err.message);
      }
      throw AppException.storageUnavailable();
    }
  }

  private async buildRunCardInput(
    callerId: string,
    activityId: string,
    include: ShareIncludeOption[],
    theme: 'default',
  ): Promise<RenderCardInput> {
    let activity;
    try {
      activity = await this.activityClient.getActivity(activityId);
    } catch (err) {
      if (err instanceof UpstreamUnavailableError) {
        throw AppException.upstreamUnavailable(err.message);
      }
      throw err;
    }

    if (!activity || activity.owner_id !== callerId || activity.deleted_at != null) {
      throw AppException.notFound('Activity');
    }

    if (activity.status !== 'verified') {
      throw AppException.notShareable('Only verified activities can be shared.');
    }

    const defaultTitle =
      activity.type === 'walk'
        ? 'Verified Walk'
        : activity.type === 'treadmill'
          ? 'Verified Treadmill'
          : 'Verified Run';

    return {
      kind: 'run',
      title: activity.title?.trim() ? activity.title : defaultTitle,
      include,
      theme,
      distance_m:
        activity.computed_distance_m ?? activity.distance_m ?? activity.reported_distance_m ?? 0,
      duration_s: activity.duration_s,
      avg_pace_s_per_km: activity.avg_pace_s_per_km ?? null,
      coins_awarded: activity.coins_awarded ?? null,
      route_polyline: activity.route_polyline ?? null,
      date_iso: activity.started_at,
    };
  }

  private async buildRaceCardInput(
    callerId: string,
    roomId: string,
    include: ShareIncludeOption[],
    theme: 'default',
  ): Promise<RenderCardInput> {
    let room;
    try {
      room = await this.roomClient.getRoomResults(roomId);
    } catch (err) {
      if (err instanceof UpstreamUnavailableError) {
        throw AppException.upstreamUnavailable(err.message);
      }
      throw err;
    }

    if (!room) {
      throw AppException.notFound('Room');
    }

    const callerResult = room.results.find((r) => r.subject_id === callerId);
    if (!callerResult) {
      throw AppException.notFound('Room');
    }

    if (room.status && room.status !== 'finished') {
      throw AppException.notShareable('Race has not finished yet.');
    }

    const didNotFinish =
      callerResult.left_early === true ||
      callerResult.finished === false ||
      (room.mode === 'distance' &&
        callerResult.finish_s === null &&
        callerResult.finished !== true);
    if (didNotFinish) {
      throw AppException.notShareable('Only finished race members can create a share card.');
    }

    const durationS =
      callerResult.finish_s ??
      room.duration_s ??
      (room.mode === 'timed' ? (room.target_value ?? null) : null);

    const computedPace =
      callerResult.avg_pace_s_per_km ??
      (durationS !== null && callerResult.distance_m > 0
        ? durationS / (callerResult.distance_m / 1000)
        : null);

    const podium = [...room.results]
      .sort((a, b) => a.rank - b.rank)
      .slice(0, 3)
      .map((entry, idx) => ({
        rank: entry.rank,
        name: entry.name?.trim() ? entry.name : `Runner ${idx + 1}`,
        finish_s: entry.finish_s,
        distance_m: entry.distance_m,
        tied: entry.tied,
      }));

    return {
      kind: 'race',
      title: room.title?.trim()
        ? room.title
        : callerResult.name?.trim()
          ? `${callerResult.name} Race`
          : 'ChaloBhaage Race',
      include,
      theme,
      distance_m: callerResult.distance_m,
      duration_s: durationS,
      avg_pace_s_per_km: computedPace,
      coins_awarded: callerResult.coins_awarded ?? null,
      route_polyline: callerResult.route_polyline ?? room.route_polyline ?? null,
      podium,
      date_iso: room.finished_at ?? null,
    };
  }

  private buildShareUrl(token: string): string {
    return `${this.config.publicBaseUrl}/s/${token}`;
  }

  private buildImageUrl(token: string): string {
    return `${this.config.publicBaseUrl}/s/${token}/image.png`;
  }
}

function isTokenUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const e = err as { code?: string; meta?: { target?: unknown } };
  if (e.code !== 'P2002') {
    return false;
  }
  const target = e.meta?.target;
  if (Array.isArray(target)) {
    return target.includes('token');
  }
  return typeof target === 'string' ? target.includes('token') : true;
}
