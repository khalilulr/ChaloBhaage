import * as crypto from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma, Share } from '@prisma/client';
import { Readable } from 'stream';
import { AppConfig } from '../../common/config/app.config';
import { RequestSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { generateShareId, generateShareToken } from '../../common/ids/generate-id';
import { MetricsService } from '../../common/metrics/metrics.service';
import {
  buildPrivacySafeRoutePreview,
  buildServerPublicTitle,
  CardRenderError,
  DEFAULT_THEME_COLORS,
  formatDateOnlyIso,
  formatDistanceKm,
  formatPace,
  InvalidIncludeError,
  InvalidThemeError,
  NormalizedPoint,
  PodiumEntry,
  RenderCardInput,
  sanitizePublicTitle,
  ShareCardOptions,
  ShareIncludeOption,
  ShareKind,
  ShareStatus,
  ShareThemeColors,
  validateIncludeOptions,
  validateTheme,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ActivityClient,
  InternalActivityRecord,
  UpstreamUnavailableError,
} from '../clients/activity.client';
import {
  InternalRoomResultEntry,
  InternalRoomResultsRecord,
  RoomClient,
} from '../clients/room.client';
import {
  buildCardImageKey,
  CARD_STORAGE,
  CardStorage,
  StorageObjectNotFoundError,
  StorageUnavailableError,
} from '../storage/card-storage.interface';
import { CardRendererService } from './card-renderer.service';
import {
  CreateShareCardDto,
  CreateShareDto,
  CreateShareResponseDto,
  ListShareCardsQueryDto,
  ShareCardEligibilityQueryDto,
  ShareCardItemPayload,
  ShareListItemDto,
  ShareListResponseDto,
} from './dto/share.dto';
import { buildPublicShareHtml, buildUnavailableShareHtml } from './public-html';
import { ShareRateLimitService } from './rate-limit.service';
import { parseThemeColors, ShareConfigService } from './share-config.service';

const MAX_TOKEN_INSERT_ATTEMPTS = 3;

interface DecodedCursor {
  created_at: Date;
  id: string;
}

export type PublicPageLookupResult =
  | { state: 'active'; html: string }
  | { state: 'gone'; status: 410; html: string }
  | { state: 'missing'; status: 404; html: string };

export type PublicImageLookupResult =
  | { state: 'active'; stream: Readable }
  | { state: 'gone'; status: 410 }
  | { state: 'missing'; status: 404 };

function computeHash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function encodeCursor(row: { created_at: Date; id: string }): string {
  return Buffer.from(
    JSON.stringify({ c: row.created_at.toISOString(), i: row.id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(raw: string): DecodedCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      c?: string;
      i?: string;
    };
    if (!parsed || typeof parsed.c !== 'string' || typeof parsed.i !== 'string' || !parsed.i) {
      return null;
    }
    const createdAt = new Date(parsed.c);
    if (Number.isNaN(createdAt.getTime())) {
      return null;
    }
    return { created_at: createdAt, id: parsed.i };
  } catch {
    return null;
  }
}

function normalizeOptions(
  input: CreateShareCardDto['options'] | undefined,
  defaults?: {
    route: { default: boolean };
    pace: { default: boolean };
    coins: { default: boolean };
    podium: { default: boolean };
  },
): ShareCardOptions {
  return {
    route: input?.route ?? defaults?.route.default ?? true,
    pace: input?.pace ?? defaults?.pace.default ?? true,
    coins: input?.coins ?? defaults?.coins.default ?? false,
    podium: input?.podium ?? defaults?.podium.default ?? false,
  };
}

function optionsToIncludes(opts: ShareCardOptions): ShareIncludeOption[] {
  const inc: ShareIncludeOption[] = [];
  if (opts.route) inc.push('route');
  if (opts.pace) inc.push('pace');
  if (opts.coins) inc.push('coins');
  if (opts.podium) inc.push('podium');
  return inc;
}

function includesToOptions(rawInclude: unknown, rawOptions: unknown): ShareCardOptions {
  if (rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)) {
    const o = rawOptions as Record<string, unknown>;
    if (
      typeof o.route === 'boolean' ||
      typeof o.pace === 'boolean' ||
      typeof o.coins === 'boolean' ||
      typeof o.podium === 'boolean'
    ) {
      return {
        route: Boolean(o.route),
        pace: Boolean(o.pace),
        coins: Boolean(o.coins),
        podium: Boolean(o.podium),
      };
    }
  }
  const arr = Array.isArray(rawInclude) ? rawInclude : [];
  return {
    route: arr.includes('route'),
    pace: arr.includes('pace'),
    coins: arr.includes('coins'),
    podium: arr.includes('podium'),
  };
}

function computeEffectiveStatus(share: Share, now = new Date()): ShareStatus {
  if (share.revoked_at != null || share.status === 'revoked') {
    return 'revoked';
  }
  if (share.disabled_at != null || share.status === 'disabled') {
    return 'disabled';
  }
  if (share.status === 'expired' || (share.expires_at != null && share.expires_at <= now)) {
    return 'expired';
  }
  return 'active';
}

function parseRoutePreview(raw: unknown): { points: NormalizedPoint[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { points: [] };
  }
  const points = (raw as { points?: unknown }).points;
  if (!Array.isArray(points)) {
    return { points: [] };
  }
  const valid: NormalizedPoint[] = [];
  for (const pt of points) {
    if (
      Array.isArray(pt) &&
      pt.length === 2 &&
      typeof pt[0] === 'number' &&
      typeof pt[1] === 'number' &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1])
    ) {
      valid.push([pt[0], pt[1]]);
    }
  }
  return { points: valid };
}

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
    @Optional() private readonly shareConfig?: ShareConfigService,
    @Optional() private readonly rateLimiter?: ShareRateLimitService,
  ) {}

  async getShareCardsConfig() {
    if (this.shareConfig) {
      return this.shareConfig.getPublicConfig();
    }
    return {
      themes: [
        {
          id: 'chalk',
          name: 'Chalk',
          shop_item_id: null,
          price: null,
          colors: DEFAULT_THEME_COLORS,
        },
      ],
      toggles: {
        route: { default: true },
        pace: { default: true },
        coins: { default: true },
        podium: { default: false },
      },
      card: { width: 1080, height: 1350 },
      public_base_url: this.config.publicBaseUrl,
    };
  }

  async getEligibility(subject: RequestSubject, query: ShareCardEligibilityQueryDto) {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const activityId = query.activity_id?.trim() || undefined;
    const roomId = query.room_id?.trim() || query.race_id?.trim() || undefined;

    if ((!activityId && !roomId) || (activityId && roomId)) {
      throw AppException.validationFailed(
        'Provide exactly one of activity_id or room_id (or race_id).',
      );
    }

    const runtime = this.shareConfig
      ? await this.shareConfig.getRuntimeConfig()
      : {
          route_trim_m: 150,
          route_jitter_ratio: 0.03,
          route_max_points: 48,
          public_base_url: this.config.publicBaseUrl,
        };

    if (activityId) {
      let activity: InternalActivityRecord | null;
      try {
        activity = await this.activityClient.getActivity(activityId);
      } catch (err) {
        if (err instanceof UpstreamUnavailableError) {
          throw AppException.serviceUnavailable(err.message);
        }
        throw err;
      }

      if (!activity || activity.deleted_at != null) {
        return {
          eligible: false,
          reason: 'not_found' as const,
          type: 'run' as const,
          preview: null,
          available_toggles: { route: false, pace: false, coins: false, podium: false },
          existing_card_id: null,
        };
      }

      if (activity.owner_id !== subject.sub) {
        return {
          eligible: false,
          reason: 'not_owner' as const,
          type: 'run' as const,
          preview: null,
          available_toggles: { route: false, pace: false, coins: false, podium: false },
          existing_card_id: null,
        };
      }

      if (activity.status !== 'verified') {
        const reason =
          activity.status === 'needs_review'
            ? ('pending_review' as const)
            : activity.status === 'rejected'
              ? ('rejected' as const)
              : ('not_verified' as const);
        return {
          eligible: false,
          reason,
          type: 'run' as const,
          preview: null,
          available_toggles: { route: false, pace: false, coins: false, podium: false },
          existing_card_id: null,
        };
      }

      const routePreview = buildPrivacySafeRoutePreview(activity.route_polyline, {
        trimMeters: runtime.route_trim_m,
        maxPoints: runtime.route_max_points,
        jitterRatio: runtime.route_jitter_ratio,
        seed: `run:${activityId}`,
      });
      const distanceM =
        activity.computed_distance_m ?? activity.distance_m ?? activity.reported_distance_m ?? 0;
      const paceVal = activity.avg_pace_s_per_km ?? null;
      const hasCoins = typeof activity.coins_awarded === 'number' && activity.coins_awarded > 0;
      const existing = await this.findLatestActiveCard(subject.sub, 'run', activityId);

      return {
        eligible: true,
        reason: null,
        type: 'run' as const,
        preview: {
          title: buildServerPublicTitle('run', {
            activityType: activity.type,
            dateIso: activity.started_at,
          }),
          date: formatDateOnlyIso(activity.started_at),
          distance_label: formatDistanceKm(distanceM),
          pace_label: formatPace(paceVal),
          coins_label: hasCoins ? `+${Math.round(activity.coins_awarded!)}` : null,
          podium_label: null,
          route_preview: routePreview,
        },
        available_toggles: {
          route: routePreview.points.length >= 2,
          pace: paceVal !== null && paceVal > 0,
          coins: hasCoins,
          podium: false,
        },
        existing_card_id: existing?.id ?? null,
      };
    }

    const targetRoomId = roomId!;
    let room: InternalRoomResultsRecord | null;
    let evaluated: Awaited<ReturnType<SharesService['evaluateRaceShareEligibility']>>;
    try {
      room = await this.roomClient.getRoomResults(targetRoomId);
      if (!room) {
        return {
          eligible: false,
          reason: 'not_found' as const,
          type: 'race' as const,
          preview: null,
          available_toggles: { route: false, pace: false, coins: false, podium: false },
          existing_card_id: null,
        };
      }
      evaluated = await this.evaluateRaceShareEligibility(subject.sub, room);
    } catch (err) {
      if (err instanceof UpstreamUnavailableError) {
        throw AppException.serviceUnavailable(err.message);
      }
      throw err;
    }
    if (!evaluated.eligible) {
      return {
        eligible: false,
        reason: evaluated.reason,
        type: 'race' as const,
        preview: null,
        available_toggles: { route: false, pace: false, coins: false, podium: false },
        existing_card_id: null,
      };
    }

    const { callerResult, computedPace, hasPodium, fieldSize } = evaluated;
    const polyline = callerResult.route_polyline ?? room.route_polyline ?? null;
    const routePreview = buildPrivacySafeRoutePreview(polyline, {
      trimMeters: runtime.route_trim_m,
      maxPoints: runtime.route_max_points,
      jitterRatio: runtime.route_jitter_ratio,
      seed: `race:${targetRoomId}`,
    });
    const hasCoins =
      typeof callerResult.coins_awarded === 'number' && callerResult.coins_awarded > 0;
    const podiumLabel = hasPodium
      ? `#${callerResult.rank}${callerResult.tied ? 'T' : ''} of ${fieldSize}`
      : null;
    const existing = await this.findLatestActiveCard(subject.sub, 'race', targetRoomId);

    return {
      eligible: true,
      reason: null,
      type: 'race' as const,
      preview: {
        title: buildServerPublicTitle('race', { dateIso: room.finished_at ?? null }),
        date: formatDateOnlyIso(room.finished_at ?? null),
        distance_label: formatDistanceKm(callerResult.distance_m),
        pace_label: formatPace(computedPace),
        coins_label: hasCoins ? `+${Math.round(callerResult.coins_awarded!)}` : null,
        podium_label: podiumLabel,
        route_preview: routePreview,
      },
      available_toggles: {
        route: routePreview.points.length >= 2,
        pace: computedPace !== null && computedPace > 0,
        coins: hasCoins,
        podium: hasPodium,
      },
      existing_card_id: existing?.id ?? null,
    };
  }

  async createShareCard(
    subject: RequestSubject,
    dto: CreateShareCardDto,
    idempotencyKeyHeader?: string,
  ): Promise<{ payload: ShareCardItemPayload; statusCode: 200 | 201 }> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    if (
      this.rateLimiter &&
      !this.rateLimiter.consume(
        `create:${subject.sub}`,
        this.config.createRateLimitMax,
        this.config.createRateLimitWindowMs,
      )
    ) {
      throw AppException.rateLimited();
    }

    const idempotencyKey =
      typeof idempotencyKeyHeader === 'string' ? idempotencyKeyHeader.trim() : '';
    if (!idempotencyKey) {
      throw AppException.idempotencyKeyRequired();
    }

    const activityId = dto.activity_id?.trim() || undefined;
    const roomId = dto.room_id?.trim() || dto.race_id?.trim() || undefined;
    if ((!activityId && !roomId) || (activityId && roomId)) {
      throw AppException.validationFailed(
        'Provide exactly one of activity_id or room_id (or race_id).',
      );
    }

    const kind: ShareKind = activityId ? 'run' : 'race';
    const refId = activityId ?? roomId!;

    const runtime = this.shareConfig
      ? await this.shareConfig.getRuntimeConfig()
      : {
          route_trim_m: 150,
          route_jitter_ratio: 0.03,
          route_max_points: 48,
          expires_after_days: null as number | null,
          toggles: {
            route: { default: true },
            pace: { default: true },
            coins: { default: true },
            podium: { default: false },
          },
          card: { width: 1080, height: 1350 },
          public_base_url: this.config.publicBaseUrl,
        };

    const resolvedOptions = normalizeOptions(dto.options, runtime.toggles);
    const requestedThemeId = dto.theme_id?.trim() || 'chalk';
    const requestHash = computeHash({
      kind,
      ref_id: refId,
      theme_id: requestedThemeId === 'default' ? 'chalk' : requestedThemeId,
      options: resolvedOptions,
    });

    const existingByIdempotency = await this.prisma.share.findFirst({
      where: { owner_id: subject.sub, idempotency_key: idempotencyKey },
    });
    if (existingByIdempotency) {
      if (
        existingByIdempotency.request_hash &&
        existingByIdempotency.request_hash !== requestHash
      ) {
        throw AppException.idempotencyConflict();
      }
      return {
        payload: this.serializeCardItem(existingByIdempotency, runtime.public_base_url, false),
        statusCode: 200,
      };
    }

    // 1. Resolve and verify source ownership + verification status server-side
    let rawData: {
      title: string;
      distanceM: number;
      durationS: number | null;
      avgPaceSPerKm: number | null;
      coinsAwarded: number | null;
      routePolyline: string | null;
      dateIso: string | null;
      podium: PodiumEntry[];
    };

    if (kind === 'run') {
      let activity: InternalActivityRecord | null;
      try {
        activity = await this.activityClient.getActivity(refId);
      } catch (err) {
        if (err instanceof UpstreamUnavailableError) {
          throw AppException.serviceUnavailable(err.message);
        }
        throw err;
      }

      if (!activity || activity.deleted_at != null) {
        throw AppException.activityNotFound('Activity not found.');
      }
      if (activity.owner_id !== subject.sub) {
        throw AppException.notOwner('You do not own this activity.');
      }
      if (activity.status !== 'verified') {
        throw AppException.activityNotVerified('Only verified runs can be shared.');
      }

      rawData = {
        title: buildServerPublicTitle('run', {
          activityType: activity.type,
          dateIso: activity.started_at,
        }),
        distanceM:
          activity.computed_distance_m ?? activity.distance_m ?? activity.reported_distance_m ?? 0,
        durationS: activity.duration_s,
        avgPaceSPerKm: activity.avg_pace_s_per_km ?? null,
        coinsAwarded: activity.coins_awarded ?? null,
        routePolyline: activity.route_polyline ?? null,
        dateIso: activity.started_at,
        podium: [],
      };
    } else {
      let room: InternalRoomResultsRecord | null;
      let evaluated: Awaited<ReturnType<SharesService['evaluateRaceShareEligibility']>>;
      try {
        room = await this.roomClient.getRoomResults(refId);
        if (!room) {
          throw AppException.activityNotFound('Race room not found.');
        }
        evaluated = await this.evaluateRaceShareEligibility(subject.sub, room);
      } catch (err) {
        if (err instanceof UpstreamUnavailableError) {
          throw AppException.serviceUnavailable(err.message);
        }
        throw err;
      }

      if (!evaluated.eligible) {
        if (evaluated.reason === 'not_owner') {
          throw AppException.notOwner(evaluated.message);
        }
        throw AppException.activityNotVerified(evaluated.message);
      }

      const { callerResult, durationS, computedPace, hasPodium, fieldSize } = evaluated;
      const podiumEntries: PodiumEntry[] = hasPodium
        ? [
            {
              rank: callerResult.rank!,
              field_size: fieldSize,
              finish_s: callerResult.finish_s,
              distance_m: callerResult.distance_m,
              tied: callerResult.tied,
            },
          ]
        : [];

      rawData = {
        title: buildServerPublicTitle('race', { dateIso: room.finished_at ?? null }),
        distanceM: callerResult.distance_m,
        durationS,
        avgPaceSPerKm: computedPace,
        coinsAwarded: callerResult.coins_awarded ?? null,
        routePolyline: callerResult.route_polyline ?? room.route_polyline ?? null,
        dateIso: room.finished_at ?? null,
        podium: podiumEntries,
      };
    }

    // 2. Build privacy-safe normalized route preview + verify option availability
    const routePreview = buildPrivacySafeRoutePreview(rawData.routePolyline, {
      trimMeters: runtime.route_trim_m,
      maxPoints: runtime.route_max_points,
      jitterRatio: runtime.route_jitter_ratio,
      seed: `${kind}:${refId}`,
    });

    if (resolvedOptions.podium && (kind !== 'race' || rawData.podium.length === 0)) {
      throw AppException.optionNotAvailable('Podium option is only available for finished races.');
    }
    if (resolvedOptions.coins && (!rawData.coinsAwarded || rawData.coinsAwarded <= 0)) {
      throw AppException.optionNotAvailable(
        'Coins option is unavailable because no coins were awarded.',
      );
    }
    if (resolvedOptions.route && routePreview.points.length < 2) {
      throw AppException.optionNotAvailable('Route option is unavailable for this activity.');
    }
    if (resolvedOptions.pace && (!rawData.avgPaceSPerKm || rawData.avgPaceSPerKm <= 0)) {
      throw AppException.optionNotAvailable('Pace option is unavailable for this activity.');
    }

    // 3. Verify theme existence and Wallet ownership BEFORE returning any duplicate
    const resolvedTheme = this.shareConfig
      ? await this.shareConfig.resolveAndVerifyTheme(requestedThemeId, subject.sub)
      : {
          id: 'chalk',
          name: 'Chalk',
          shop_item_id: null,
          price: null,
          colors: DEFAULT_THEME_COLORS,
        };

    // 4. Deduplicate active card with identical activity + options
    const dedupeKey = computeHash({
      options: resolvedOptions,
    });
    const now = new Date();
    const existingDuplicate = await this.prisma.share.findFirst({
      where: {
        owner_id: subject.sub,
        kind,
        ref_id: refId,
        dedupe_key: dedupeKey,
        status: 'active',
        revoked_at: null,
        disabled_at: null,
        OR: [{ expires_at: null }, { expires_at: { gt: now } }],
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
    if (existingDuplicate) {
      return {
        payload: this.serializeCardItem(existingDuplicate, runtime.public_base_url, true),
        statusCode: 200,
      };
    }

    // 5. Render PNG from stored/derived privacy-safe inputs
    const includes = optionsToIncludes(resolvedOptions);
    const renderInput: RenderCardInput = {
      kind,
      title: rawData.title,
      include: includes,
      theme: resolvedTheme.id,
      theme_colors: resolvedTheme.colors,
      distance_m: rawData.distanceM,
      duration_s: rawData.durationS,
      avg_pace_s_per_km: rawData.avgPaceSPerKm,
      coins_awarded: rawData.coinsAwarded,
      route_polyline: null,
      normalized_points: routePreview.points,
      podium: rawData.podium,
      date_iso: rawData.dateIso,
    };

    let pngBuffer: Buffer;
    try {
      pngBuffer = await this.cardRenderer.render(renderInput);
    } catch (err) {
      if (err instanceof CardRenderError) {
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

    const dateLabel = formatDateOnlyIso(rawData.dateIso);
    const distanceLabel = formatDistanceKm(rawData.distanceM);
    const expiresAt =
      runtime.expires_after_days !== null && runtime.expires_after_days > 0
        ? new Date(now.getTime() + runtime.expires_after_days * 24 * 60 * 60 * 1000)
        : null;

    let createdRow: Share | null = null;
    try {
      for (let attempt = 0; attempt < MAX_TOKEN_INSERT_ATTEMPTS; attempt++) {
        const candidateToken = generateShareToken();
        try {
          createdRow = await this.prisma.share.create({
            data: {
              id: shareId,
              token: candidateToken,
              owner_id: subject.sub,
              kind,
              ref_id: refId,
              include: includes as unknown as Prisma.InputJsonValue,
              theme: resolvedTheme.id,
              theme_id: resolvedTheme.id,
              theme_colors: resolvedTheme.colors as unknown as Prisma.InputJsonValue,
              options: resolvedOptions as unknown as Prisma.InputJsonValue,
              status: 'active',
              title: rawData.title,
              date_label: dateLabel,
              distance_label: distanceLabel,
              route_preview: routePreview as unknown as Prisma.InputJsonValue,
              image_key: imageKey,
              idempotency_key: idempotencyKey,
              request_hash: requestHash,
              dedupe_key: dedupeKey,
              expires_at: expiresAt,
            },
          });
          break;
        } catch (err) {
          if (isTokenUniqueViolation(err) && attempt < MAX_TOKEN_INSERT_ATTEMPTS - 1) {
            continue;
          }
          if (isConstraintViolation(err, 'shares_owner_idempotency_uq')) {
            await this.cardStorage.delete(imageKey).catch(() => undefined);
            const raced = await this.prisma.share.findFirst({
              where: { owner_id: subject.sub, idempotency_key: idempotencyKey },
            });
            if (raced) {
              if (raced.request_hash && raced.request_hash !== requestHash) {
                throw AppException.idempotencyConflict();
              }
              return {
                payload: this.serializeCardItem(raced, runtime.public_base_url, false),
                statusCode: 200,
              };
            }
          }
          if (isConstraintViolation(err, 'shares_active_dedupe_uq')) {
            await this.cardStorage.delete(imageKey).catch(() => undefined);
            const racedDup = await this.prisma.share.findFirst({
              where: {
                owner_id: subject.sub,
                kind,
                ref_id: refId,
                dedupe_key: dedupeKey,
                status: 'active',
              },
              orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
            });
            if (racedDup) {
              return {
                payload: this.serializeCardItem(racedDup, runtime.public_base_url, true),
                statusCode: 200,
              };
            }
          }
          throw err;
        }
      }
    } catch (err) {
      await this.cardStorage.delete(imageKey).catch(() => undefined);
      throw err;
    }

    if (!createdRow) {
      await this.cardStorage.delete(imageKey).catch(() => undefined);
      throw new Error('Failed to allocate unique share token.');
    }

    this.metrics.sharesCreatedTotal.inc({ kind });

    return {
      payload: this.serializeCardItem(createdRow, runtime.public_base_url, false),
      statusCode: 201,
    };
  }

  async listShareCards(subject: RequestSubject, query: ListShareCardsQueryDto) {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const limit = Math.min(50, Math.max(1, query.limit ?? 20));
    const decoded = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !decoded) {
      throw AppException.validationFailed('Invalid pagination cursor.', [
        { field: 'cursor', rule: 'INVALID_CURSOR', message: 'Invalid cursor.' },
      ]);
    }

    const runtime = this.shareConfig
      ? await this.shareConfig.getRuntimeConfig()
      : { public_base_url: this.config.publicBaseUrl };
    const now = new Date();

    const statusFilter: Prisma.ShareWhereInput = (() => {
      if (!query.status) {
        return { revoked_at: null, status: { not: 'revoked' } };
      }
      if (query.status === 'active') {
        return {
          status: 'active',
          revoked_at: null,
          disabled_at: null,
          OR: [{ expires_at: null }, { expires_at: { gt: now } }],
        };
      }
      if (query.status === 'expired') {
        return {
          OR: [
            { status: 'expired' },
            { status: 'active', revoked_at: null, disabled_at: null, expires_at: { lte: now } },
          ],
        };
      }
      if (query.status === 'revoked') {
        return { OR: [{ status: 'revoked' }, { revoked_at: { not: null } }] };
      }
      return { status: 'disabled' };
    })();

    const cursorFilter: Prisma.ShareWhereInput = decoded
      ? {
          OR: [
            { created_at: { lt: decoded.created_at } },
            { created_at: decoded.created_at, id: { lt: decoded.id } },
          ],
        }
      : {};

    const rows = await this.prisma.share.findMany({
      where: {
        AND: [{ owner_id: subject.sub }, statusFilter, cursorFilter],
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? encodeCursor(pageRows[pageRows.length - 1]) : null;

    return {
      items: pageRows.map((r) => this.serializeCardItem(r, runtime.public_base_url)),
      next_cursor: nextCursor,
    };
  }

  async revokeShareCard(
    id: string,
    subject: RequestSubject,
  ): Promise<{ id: string; status: 'revoked'; revoked: true }> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const existing = await this.prisma.share.findUnique({ where: { id } });
    if (existing && existing.owner_id !== subject.sub) {
      throw AppException.notFound('Share');
    }

    if (!existing) {
      return { id, status: 'revoked', revoked: true };
    }

    if (existing.revoked_at !== null && existing.status === 'revoked') {
      return { id, status: 'revoked', revoked: true };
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
      where: { id, owner_id: subject.sub },
      data: {
        status: 'revoked',
        revoked_at: existing.revoked_at ?? new Date(),
      },
    });

    this.metrics.sharesRevokedTotal.inc();
    return { id, status: 'revoked', revoked: true };
  }

  async createShare(subject: RequestSubject, dto: CreateShareDto): Promise<CreateShareResponseDto> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    let include: ShareIncludeOption[];
    let theme: 'default' | 'chalk';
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

    const routePreview = buildPrivacySafeRoutePreview(renderInput.route_polyline, {
      trimMeters: 150,
      maxPoints: 48,
      jitterRatio: 0.03,
      seed: `${dto.kind}:${dto.ref_id}`,
    });
    const opts = includesToOptions(include, null);

    let pngBuffer: Buffer;
    try {
      pngBuffer = await this.cardRenderer.render({
        ...renderInput,
        theme_colors: DEFAULT_THEME_COLORS,
        normalized_points: routePreview.points.length >= 2 ? routePreview.points : undefined,
      });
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
              theme_id: theme === 'default' ? 'chalk' : theme,
              theme_colors: DEFAULT_THEME_COLORS as unknown as Prisma.InputJsonValue,
              options: opts as unknown as Prisma.InputJsonValue,
              status: 'active',
              title: sanitizePublicTitle(renderInput.title),
              date_label: formatDateOnlyIso(renderInput.date_iso),
              distance_label: formatDistanceKm(renderInput.distance_m),
              route_preview: routePreview as unknown as Prisma.InputJsonValue,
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
      data: { status: 'revoked', revoked_at: new Date() },
    });

    this.metrics.sharesRevokedTotal.inc();
  }

  async lookupPublicSharePage(
    token: string,
    clientIp = 'unknown',
  ): Promise<PublicPageLookupResult> {
    if (
      this.rateLimiter &&
      !this.rateLimiter.consume(
        `pub:${clientIp}`,
        this.config.publicRateLimitMax,
        this.config.publicRateLimitWindowMs,
      )
    ) {
      throw AppException.rateLimited();
    }

    const share = await this.prisma.share.findUnique({ where: { token } });
    if (!share) {
      return { state: 'missing', status: 404, html: buildUnavailableShareHtml() };
    }

    const status = computeEffectiveStatus(share);
    if (status !== 'active') {
      return { state: 'gone', status: 410, html: buildUnavailableShareHtml() };
    }

    const colors = parseThemeColors(share.theme_colors);
    const html = buildPublicShareHtml({
      kind: share.kind as ShareKind,
      pageUrl: this.buildShareUrl(share.token),
      imageUrl: this.buildImageUrl(share.token),
      background: colors.background,
    });

    return { state: 'active', html };
  }

  async lookupPublicShareImageStream(
    token: string,
    clientIp = 'unknown',
  ): Promise<PublicImageLookupResult> {
    if (
      this.rateLimiter &&
      !this.rateLimiter.consume(
        `pub:${clientIp}`,
        this.config.publicRateLimitMax,
        this.config.publicRateLimitWindowMs,
      )
    ) {
      throw AppException.rateLimited();
    }

    const share = await this.prisma.share.findUnique({ where: { token } });
    if (!share) {
      return { state: 'missing', status: 404 };
    }

    const status = computeEffectiveStatus(share);
    if (status !== 'active') {
      return { state: 'gone', status: 410 };
    }

    try {
      const stream = await this.cardStorage.getStream(share.image_key);
      return { state: 'active', stream };
    } catch (err) {
      if (err instanceof StorageObjectNotFoundError) {
        return { state: 'gone', status: 410 };
      }
      if (err instanceof StorageUnavailableError) {
        throw AppException.storageUnavailable(err.message);
      }
      throw AppException.storageUnavailable();
    }
  }

  async getPublicSharePage(token: string): Promise<{ html: string }> {
    const res = await this.lookupPublicSharePage(token);
    if (res.state !== 'active') {
      throw AppException.notFound('Share');
    }
    return { html: res.html };
  }

  async getPublicShareImageStream(token: string): Promise<{ stream: Readable }> {
    const res = await this.lookupPublicShareImageStream(token);
    if (res.state !== 'active') {
      throw AppException.notFound('Share image');
    }
    return { stream: res.stream };
  }

  private async findLatestActiveCard(ownerId: string, kind: ShareKind, refId: string) {
    const now = new Date();
    return this.prisma.share.findFirst({
      where: {
        owner_id: ownerId,
        kind,
        ref_id: refId,
        status: 'active',
        revoked_at: null,
        disabled_at: null,
        OR: [{ expires_at: null }, { expires_at: { gt: now } }],
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
  }

  private serializeCardItem(row: Share, baseUrl: string, existing?: boolean): ShareCardItemPayload {
    const effectiveStatus = computeEffectiveStatus(row);
    const palette: ShareThemeColors = parseThemeColors(row.theme_colors);
    const url = `${baseUrl}/s/${row.token}`;
    const imageUrl = effectiveStatus === 'active' ? `${baseUrl}/s/${row.token}/image.png` : null;

    return {
      id: row.id,
      share_id: row.id,
      type: row.kind as ShareKind,
      title: sanitizePublicTitle(row.title || 'ChaloBhaage'),
      date: row.date_label || formatDateOnlyIso(row.created_at.toISOString()),
      distance_label: row.distance_label || '0.00 KM',
      route_preview: parseRoutePreview(row.route_preview),
      theme_id: row.theme_id || (row.theme === 'default' ? 'chalk' : row.theme),
      options: includesToOptions(row.include, row.options),
      url,
      image_url: imageUrl,
      status: effectiveStatus,
      thumbnail: {
        background: palette.background,
        route_stroke: palette.route_stroke,
      },
      created_at: row.created_at.toISOString(),
      ...(existing !== undefined ? { existing } : {}),
    };
  }

  private async buildRunCardInput(
    callerId: string,
    activityId: string,
    include: ShareIncludeOption[],
    theme: 'default' | 'chalk',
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

    return {
      kind: 'run',
      title: buildServerPublicTitle('run', {
        activityType: activity.type,
        dateIso: activity.started_at,
      }),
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
    theme: 'default' | 'chalk',
  ): Promise<RenderCardInput> {
    let room;
    let evaluated: Awaited<ReturnType<SharesService['evaluateRaceShareEligibility']>>;
    try {
      room = await this.roomClient.getRoomResults(roomId);
      if (!room) {
        throw AppException.notFound('Room');
      }
      evaluated = await this.evaluateRaceShareEligibility(callerId, room);
    } catch (err) {
      if (err instanceof UpstreamUnavailableError) {
        throw AppException.upstreamUnavailable(err.message);
      }
      throw err;
    }

    if (!evaluated.eligible) {
      if (evaluated.reason === 'not_owner') {
        throw AppException.notFound('Room');
      }
      throw AppException.notShareable(evaluated.message);
    }

    const { callerResult, durationS, computedPace, hasPodium, fieldSize } = evaluated;
    const podium: PodiumEntry[] = hasPodium
      ? [
          {
            rank: callerResult.rank!,
            field_size: fieldSize,
            finish_s: callerResult.finish_s,
            distance_m: callerResult.distance_m,
            tied: callerResult.tied,
          },
        ]
      : [];

    return {
      kind: 'race',
      title: buildServerPublicTitle('race', { dateIso: room.finished_at ?? null }),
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

  /**
   * Shared gate for race card eligibility & creation: verifies finished race membership,
   * requires the caller's race activity to be verified (never disqualified/review/deleted),
   * and computes adjusted field size excluding disqualified/non-finishing runners.
   */
  private async evaluateRaceShareEligibility(
    callerId: string,
    room: InternalRoomResultsRecord,
  ): Promise<
    | {
        eligible: false;
        reason: 'not_owner' | 'not_verified' | 'pending_review' | 'rejected';
        message: string;
      }
    | {
        eligible: true;
        callerResult: InternalRoomResultEntry;
        durationS: number | null;
        computedPace: number | null;
        hasPodium: boolean;
        fieldSize: number;
      }
  > {
    if (room.status && room.status !== 'finished') {
      return {
        eligible: false,
        reason: 'not_verified',
        message: 'Race has not finished yet.',
      };
    }

    const callerResult = room.results.find((r) => r.subject_id === callerId);
    if (!callerResult) {
      return {
        eligible: false,
        reason: 'not_owner',
        message: 'You were not a participant in this race.',
      };
    }

    const didNotFinish =
      callerResult.left_early === true ||
      callerResult.finished === false ||
      callerResult.verification_state === 'left' ||
      callerResult.verification_state === 'dnf' ||
      (room.mode === 'distance' &&
        callerResult.finish_s === null &&
        callerResult.finished !== true);
    if (didNotFinish) {
      return {
        eligible: false,
        reason: 'not_verified',
        message: 'Only finished race members can share a card.',
      };
    }

    if (
      callerResult.verification_state === 'disqualified' ||
      callerResult.activity_status === 'rejected' ||
      callerResult.activity_status === 'deleted'
    ) {
      return {
        eligible: false,
        reason: 'rejected',
        message: 'Disqualified or rejected race activities cannot be shared.',
      };
    }

    if (
      callerResult.verification_state === 'under_review' ||
      callerResult.activity_status === 'needs_review'
    ) {
      return {
        eligible: false,
        reason: 'pending_review',
        message: 'Race activity is under verification review and cannot be shared yet.',
      };
    }

    let isVerified =
      callerResult.verification_state === 'verified' || callerResult.activity_status === 'verified';

    if (callerResult.activity_id) {
      let activity: InternalActivityRecord | null;
      try {
        activity = await this.activityClient.getActivity(callerResult.activity_id);
      } catch (err) {
        if (err instanceof UpstreamUnavailableError) {
          throw err;
        }
        throw err;
      }

      if (!activity || activity.deleted_at != null || activity.status === 'rejected') {
        return {
          eligible: false,
          reason: 'rejected',
          message: 'Only verified, non-deleted race activities can be shared.',
        };
      }
      if (activity.status === 'needs_review') {
        return {
          eligible: false,
          reason: 'pending_review',
          message: 'Race activity is under verification review and cannot be shared yet.',
        };
      }
      if (activity.status !== 'verified') {
        return {
          eligible: false,
          reason: 'not_verified',
          message: 'Only verified race activities can be shared.',
        };
      }
      isVerified = true;
    }

    if (!isVerified) {
      return {
        eligible: false,
        reason: 'not_verified',
        message: 'Only verified race activities can be shared.',
      };
    }

    const eligibleRankedCount = room.results.filter((r) => {
      if (
        r.verification_state === 'disqualified' ||
        r.verification_state === 'left' ||
        r.verification_state === 'dnf' ||
        r.activity_status === 'rejected' ||
        r.activity_status === 'deleted' ||
        r.left_early === true
      ) {
        return false;
      }
      return Number.isInteger(r.rank) && (r.rank as number) >= 1;
    }).length;
    const fieldSize =
      eligibleRankedCount > 0
        ? eligibleRankedCount
        : room.results.filter(
            (r) =>
              r.verification_state !== 'disqualified' &&
              r.activity_status !== 'rejected' &&
              r.activity_status !== 'deleted',
          ).length;

    const durationS =
      callerResult.finish_s ??
      room.duration_s ??
      (room.mode === 'timed' ? (room.target_value ?? null) : null);
    const computedPace =
      callerResult.avg_pace_s_per_km ??
      (durationS !== null && callerResult.distance_m > 0
        ? durationS / (callerResult.distance_m / 1000)
        : null);
    const hasPodium =
      callerResult.rank !== null && Number.isInteger(callerResult.rank) && callerResult.rank >= 1;

    return {
      eligible: true,
      callerResult,
      durationS,
      computedPace,
      hasPodium,
      fieldSize,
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
  return isConstraintViolation(err, 'token');
}

function isConstraintViolation(err: unknown, hint: string): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const e = err as { code?: string; meta?: { target?: unknown }; message?: string };
  if (e.code !== 'P2002') {
    return false;
  }
  const target = e.meta?.target;
  if (Array.isArray(target)) {
    return target.some((t) => String(t).includes(hint));
  }
  return String(target ?? e.message ?? '').includes(hint);
}
