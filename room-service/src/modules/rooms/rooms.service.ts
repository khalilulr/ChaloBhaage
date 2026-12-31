import * as crypto from 'crypto';
import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Member, Prisma, Room } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { RoomConfigService } from '../../common/config/room-config.service';
import { RequestSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { JwtVerifierService } from '../../common/guards/jwt-verifier.service';
import {
  generateEventId,
  generateGuestDeviceId,
  generateMemberId,
  generateNoticeAcceptanceId,
  generateRoomEventId,
  generateRoomId,
} from '../../common/ids/generate-id';
import {
  LiveMode,
  ROOM_PALETTE,
  RankedResult,
  RoomMode,
  RoomSettingsConfig,
  RoomStatus,
  SubjectType,
  WS_CLOSE_FORBIDDEN,
  buildEnrichedRunners,
  buildRaceMeta,
  buildRoomLink,
  buildRoomTitle,
  canAccessPathsChannel,
  canStartRoom,
  colorKeyForColor,
  computeAdjustedRoomResults,
  computeDistanceFinishSeconds,
  computeGoAt,
  computeTimedEndAt,
  decideLiveMode,
  deriveRoomStatus,
  downsamplePathPoints,
  evaluateDistanceFinishGrace,
  extractInitial,
  formatUiTarget,
  generateRoomCode,
  isDisconnectGraceExpired,
  isDistanceRaceTimedOut,
  isNameTaken,
  isTimedRaceExpired,
  isValidRoomCode,
  normalizeRoomCode,
  pickNextColor,
  rankRaceResults,
  resolveUiTargetToInternal,
  selectNextHost,
  shouldRoomFinish,
  validateInternalTargetValue,
  validateMemberName,
  validateSlotUpdate,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import {
  ROOM_REDIS_FINISH_TTL_S,
  RedisRoomStateSnapshot,
  RedisService,
} from '../../redis/redis.service';
import { ContractValidatorService } from '../events/contract-validator.service';
import { ResultVerificationService } from '../events/result-verification.service';
import { ActivityClientService } from './activity-client.service';
import {
  CreateRoomDto,
  FinishRoomDto,
  JoinRoomDto,
  LeaveRoomDto,
  UpdateRoomDto,
} from './dto/room.dto';
import { IdentityClientService } from './identity-client.service';
import { VerificationClientService } from './verification-client.service';

interface LockedRoomRow {
  id: string;
  code: string;
  host_member_id: string | null;
  mode: string;
  target_value: number;
  title: string | null;
  slots: number;
  status: string;
  live_mode: string | null;
  notice_version: string | null;
  event_version: number;
  results_version: number;
  go_at: Date | null;
  created_by: string;
  created_at: Date;
  last_activity_at: Date;
  finished_at: Date | null;
  closed_at: Date | null;
  closed_reason: string | null;
  finish_grace_until?: Date | null;
}

interface FinalizedRoomPayload {
  room: LockedRoomRow;
  members: Member[];
  ranked: RankedResult[];
  finishedAt: Date;
  closedReason: 'all_finished' | 'all_left' | 'timeout';
}

const MAX_CODE_RETRIES = 5;
const LOOKUP_RATE_LIMIT_PER_MIN = 20;

function isPrismaUniqueError(err: unknown, constraintHint?: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
    return false;
  }
  if (!constraintHint) return true;
  const target = err.meta?.target;
  if (Array.isArray(target)) {
    return target.some((t) => String(t).includes(constraintHint));
  }
  if (typeof target === 'string') {
    return target.includes(constraintHint);
  }
  return err.message.includes(constraintHint);
}

function hashPayload(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function mapLookupStatus(
  status: RoomStatus,
): 'lobby' | 'countdown' | 'running' | 'finished' | 'closed' {
  if (status === 'live') return 'running';
  if (status === 'cancelled') return 'closed';
  return status;
}

@Injectable()
export class RoomsService implements OnModuleDestroy {
  private readonly logger = new Logger(RoomsService.name);
  private readonly countdownTimers = new Map<string, NodeJS.Timeout>();
  private readonly finishTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly redis: RedisService,
    private readonly config: AppConfig,
    private readonly roomConfigService: RoomConfigService,
    private readonly jwtVerifier: JwtVerifierService,
    private readonly identityClient: IdentityClientService,
    private readonly contractValidator: ContractValidatorService,
    @Optional() private readonly activityClient?: ActivityClientService,
    @Optional() private readonly resultVerification?: ResultVerificationService,
    @Optional() private readonly verificationClient?: VerificationClientService,
  ) {}

  onModuleDestroy(): void {
    for (const timer of this.countdownTimers.values()) {
      clearTimeout(timer);
    }
    this.countdownTimers.clear();
    for (const timer of this.finishTimers.values()) {
      clearTimeout(timer);
    }
    this.finishTimers.clear();
  }

  async getRecentRooms(subject: RequestSubject, limit = 3) {
    const cfg = await this.roomConfigService.getSettings();
    const clampedLimit = Math.min(20, Math.max(1, limit));

    const memberRows = await this.prisma.member.findMany({
      where: {
        subject_id: subject.sub,
        removed: false,
        room: { status: 'finished' },
      },
      include: {
        room: {
          include: {
            results: true,
          },
        },
      },
      orderBy: [{ room: { finished_at: 'desc' } }, { room: { created_at: 'desc' } }],
      take: clampedLimit,
    });

    const items = memberRows.map((m) => {
      const r = m.room;
      const mode = r.mode as RoomMode;
      const uiTarget = formatUiTarget(mode, r.target_value);
      const adjusted = computeAdjustedRoomResults(
        mode,
        r.results.map((res) => ({
          memberId: res.member_id,
          distanceM: res.distance_m,
          finishS: res.finish_s,
          leftEarly: res.left_early,
          originalRank: res.original_rank ?? res.rank,
          storedRank: res.rank,
          activityId: res.activity_id,
          activityStatus: res.activity_status,
        })),
        this.config.tieWindowM,
      );
      const myResult = adjusted.items.find((res) => res.memberId === m.id);
      const runnerCount = r.results.length;
      const canRematch =
        subject.sub_type === 'user' && cfg.race_types.some((rt) => rt.type === mode);

      return {
        room_id: r.id,
        code: r.code,
        title: r.title ?? buildRoomTitle(mode, r.target_value),
        race_type: mode,
        target: uiTarget.target,
        unit: uiTarget.unit,
        target_value: r.target_value,
        slots: r.slots,
        finished_at: r.finished_at ? r.finished_at.toISOString() : null,
        my_position: myResult?.rank ?? null,
        my_verification_state: myResult?.verificationState ?? null,
        results_version: r.results_version,
        runner_count: runnerCount,
        can_rematch: canRematch,
      };
    });

    return { items };
  }

  async lookupRoom(
    rawCode: string,
    rawAuthHeader: string | string[] | undefined,
    clientIp: string,
  ) {
    let callerId: string | null = null;
    const bearer = this.jwtVerifier.extractBearerToken(rawAuthHeader);
    if (bearer) {
      try {
        const subj = await this.jwtVerifier.verifyToken(bearer);
        callerId = subj.sub;
      } catch {
        callerId = null;
      }
    }

    const ipRate = await this.redis.consumeRateLimit(
      `rl:room:lookup:ip:${clientIp}`,
      LOOKUP_RATE_LIMIT_PER_MIN,
      60,
    );
    if (!ipRate.allowed) {
      throw AppException.rateLimited(ipRate.retryAfterS);
    }
    if (callerId) {
      const userRate = await this.redis.consumeRateLimit(
        `rl:room:lookup:user:${callerId}`,
        LOOKUP_RATE_LIMIT_PER_MIN,
        60,
      );
      if (!userRate.allowed) {
        throw AppException.rateLimited(userRate.retryAfterS);
      }
    }

    const code = normalizeRoomCode(rawCode);
    const cfg = await this.roomConfigService.getSettings();
    if (!isValidRoomCode(code, cfg.code_length)) {
      throw AppException.roomNotFound();
    }

    const room = await this.prisma.room.findUnique({
      where: { code },
      include: {
        members: {
          where: { left_at: null, removed: false },
          orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
        },
      },
    });
    if (!room) {
      throw AppException.roomNotFound();
    }

    const now = new Date();
    const effectiveStatus = await this.reconcileClockStatus(room, room.members, now);
    const hostMember = room.members.find((m) => m.id === room.host_member_id);
    const mappedStatus = mapLookupStatus(effectiveStatus);
    const joined = room.members.length;
    const livePositions =
      decideLiveMode(room.members.map((m) => ({ subjectType: m.subject_type as SubjectType }))) ===
      'live';

    let cannotJoinReason: null | 'full' | 'locked' | 'started' | 'closed' = null;
    if (mappedStatus === 'closed' || mappedStatus === 'finished') {
      cannotJoinReason = 'closed';
    } else if (mappedStatus === 'countdown' || mappedStatus === 'running') {
      cannotJoinReason = 'started';
    } else if (joined >= room.slots) {
      cannotJoinReason = 'full';
    }

    const mode = room.mode as RoomMode;
    return {
      room_id: room.id,
      code: room.code,
      title: room.title ?? buildRoomTitle(mode, room.target_value),
      host_display_name: hostMember?.name ?? 'Runner',
      joined,
      slots: room.slots,
      live_positions: livePositions,
      status: mappedStatus,
      joinable: cannotJoinReason === null,
      cannot_join_reason: cannotJoinReason,
    };
  }

  async createRoom(subject: RequestSubject, dto: CreateRoomDto, idempotencyKeyHeader?: string) {
    const cfg = await this.roomConfigService.getSettings();
    const isModernCreate =
      dto.race_type !== undefined ||
      dto.target !== undefined ||
      dto.accept_notice_version !== undefined;

    const trimmedKey = typeof idempotencyKeyHeader === 'string' ? idempotencyKeyHeader.trim() : '';

    if (isModernCreate && trimmedKey.length === 0) {
      throw AppException.idempotencyKeyRequired();
    }

    const raceType: RoomMode | undefined = dto.race_type ?? dto.mode;
    if (raceType !== 'distance' && raceType !== 'timed') {
      throw AppException.validationFailed('race_type must be distance or timed.', [
        { field: 'race_type', rule: 'IS_IN', message: 'race_type must be distance or timed.' },
      ]);
    }

    if (dto.slots < cfg.slots.min || dto.slots > cfg.slots.max) {
      if (dto.slots < cfg.slots.min) {
        throw AppException.slotsTooLow(1, cfg.slots.min);
      }
      throw AppException.validationFailed(
        `slots must be between ${cfg.slots.min} and ${cfg.slots.max}.`,
        [{ field: 'slots', rule: 'RANGE', message: 'slots out of configured bounds' }],
      );
    }

    let resolvedTargetValue: number;
    if (dto.target !== undefined) {
      const targetCheck = resolveUiTargetToInternal(raceType, dto.target, cfg);
      if (!targetCheck.valid) {
        throw AppException.validationFailed(targetCheck.reason, [
          { field: 'target', rule: 'RANGE', message: targetCheck.reason },
        ]);
      }
      resolvedTargetValue = targetCheck.targetValue;
    } else if (dto.target_value !== undefined) {
      const targetCheck = validateInternalTargetValue(raceType, dto.target_value, cfg);
      if (!targetCheck.valid) {
        throw AppException.validationFailed(targetCheck.reason, [
          { field: 'target_value', rule: 'RANGE', message: targetCheck.reason },
        ]);
      }
      resolvedTargetValue = dto.target_value;
    } else {
      throw AppException.validationFailed('target is required.', [
        { field: 'target', rule: 'REQUIRED', message: 'target or target_value is required.' },
      ]);
    }

    const noticeVersion = cfg.notice.version;
    if (isModernCreate && dto.accept_notice_version !== noticeVersion) {
      throw AppException.noticeRequired(noticeVersion);
    }

    let resolvedHostName = dto.host_name ?? dto.name;
    if (!resolvedHostName || resolvedHostName.trim().length === 0) {
      resolvedHostName = (await this.identityClient.getUserDisplayName(subject.sub)) ?? 'Host';
    }
    const nameCheck = validateMemberName(
      resolvedHostName,
      cfg.runner_name.min,
      cfg.runner_name.max,
    );
    if (!nameCheck.valid) {
      throw AppException.validationFailed(nameCheck.reason, [
        { field: 'host_name', rule: 'LENGTH', message: nameCheck.reason },
      ]);
    }

    const requestHash = hashPayload({
      race_type: raceType,
      target_value: resolvedTargetValue,
      slots: dto.slots,
      accept_notice_version: dto.accept_notice_version ?? null,
    });

    if (trimmedKey.length > 0 && this.prisma.roomIdempotencyKey) {
      const existingKey = await this.prisma.roomIdempotencyKey.findUnique({
        where: {
          scope_subject_id_idempotency_key: {
            scope: 'create_room',
            subject_id: subject.sub,
            idempotency_key: trimmedKey,
          },
        },
      });
      if (existingKey) {
        if (existingKey.request_hash !== requestHash) {
          throw AppException.idempotencyConflict();
        }
        return existingKey.response_json as Record<string, unknown>;
      }
    }

    const title = buildRoomTitle(raceType, resolvedTargetValue);

    for (let attempt = 0; attempt < MAX_CODE_RETRIES; attempt++) {
      const roomId = generateRoomId();
      const memberId = generateMemberId();
      const code = generateRoomCode(cfg.code_length);

      try {
        const created = await this.txHelper.runInTransaction(async (tx) => {
          await tx.$executeRaw`
            SELECT pg_advisory_xact_lock(hashtext(${`subject_open_room:${subject.sub}`}))
          `;

          if (trimmedKey.length > 0 && tx.roomIdempotencyKey) {
            const existingKey = await tx.roomIdempotencyKey.findUnique({
              where: {
                scope_subject_id_idempotency_key: {
                  scope: 'create_room',
                  subject_id: subject.sub,
                  idempotency_key: trimmedKey,
                },
              },
            });
            if (existingKey) {
              if (existingKey.request_hash !== requestHash) {
                throw AppException.idempotencyConflict();
              }
              return { replayResponse: existingKey.response_json as Record<string, unknown> };
            }
          }

          const existingOpen = await tx.member.findFirst({
            where: {
              subject_id: subject.sub,
              left_at: null,
              removed: false,
              room: { status: { in: ['lobby', 'countdown', 'live'] } },
            },
            include: { room: true },
          });
          if (existingOpen) {
            const openEff = deriveRoomStatus(
              existingOpen.room.status as RoomStatus,
              existingOpen.room.go_at,
              new Date(),
              existingOpen.room.mode as RoomMode,
              existingOpen.room.target_value,
            );
            if (openEff === 'lobby' || openEff === 'countdown' || openEff === 'live') {
              throw AppException.alreadyInRoom(
                existingOpen.room_id,
                'You already have an active race room open.',
              );
            }
          }

          const now = new Date();
          const room = await tx.room.create({
            data: {
              id: roomId,
              code,
              host_member_id: memberId,
              mode: raceType,
              target_value: resolvedTargetValue,
              title,
              slots: dto.slots,
              status: 'lobby',
              live_mode: null,
              notice_version: dto.accept_notice_version ?? noticeVersion,
              event_version: 1,
              created_by: subject.sub,
              last_activity_at: now,
            },
          });

          const hostMember = await tx.member.create({
            data: {
              id: memberId,
              room_id: roomId,
              subject_id: subject.sub,
              subject_type: subject.sub_type,
              name: nameCheck.name,
              color: ROOM_PALETTE[0],
              premium: subject.premium,
              connected: true,
              last_seen_at: now,
              notice_version: dto.accept_notice_version ?? noticeVersion,
              notice_accepted_at: dto.accept_notice_version ? now : null,
            },
          });

          if (dto.accept_notice_version && tx.roomNoticeAcceptance) {
            await tx.roomNoticeAcceptance.upsert({
              where: {
                subject_id_version: {
                  subject_id: subject.sub,
                  version: dto.accept_notice_version,
                },
              },
              create: {
                id: generateNoticeAcceptanceId(),
                subject_id: subject.sub,
                version: dto.accept_notice_version,
                accepted_at: now,
              },
              update: { accepted_at: now },
            });
          }

          const responsePayload = this.buildRoomStatePayload(
            room,
            [hostMember],
            subject.sub,
            cfg,
            now,
          );

          if (trimmedKey.length > 0 && tx.roomIdempotencyKey) {
            await tx.roomIdempotencyKey.create({
              data: {
                scope: 'create_room',
                subject_id: subject.sub,
                idempotency_key: trimmedKey,
                request_hash: requestHash,
                room_id: room.id,
                response_json: responsePayload as unknown as Prisma.InputJsonValue,
                created_at: now,
              },
            });
          }

          return { room, members: [hostMember], responsePayload };
        });

        if ('replayResponse' in created && created.replayResponse) {
          return created.replayResponse;
        }

        await this.syncRedisState(created.room, created.members);
        return created.responsePayload;
      } catch (err) {
        if (isPrismaUniqueError(err, 'code') && attempt < MAX_CODE_RETRIES - 1) {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Failed to generate a unique room code after retries.');
  }

  async getRoomByCode(rawCode: string) {
    const cfg = await this.roomConfigService.getSettings();
    const code = normalizeRoomCode(rawCode);
    if (!isValidRoomCode(code, cfg.code_length)) {
      throw AppException.notFound('Room');
    }

    const room = await this.prisma.room.findUnique({
      where: { code },
      include: {
        members: {
          where: { left_at: null, removed: false },
          orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
        },
      },
    });

    if (!room) {
      throw AppException.notFound('Room');
    }

    const now = new Date();
    const effectiveStatus = await this.reconcileClockStatus(room, room.members, now);
    const hostMember = room.members.find((m) => m.id === room.host_member_id);
    const noticeLines = this.config.explicitRoomNoticeLines ?? [cfg.notice.body];

    return {
      mode: room.mode as RoomMode,
      target_value: room.target_value,
      slots: room.slots,
      joined: room.members.length,
      host_name: hostMember?.name ?? null,
      status: effectiveStatus,
      notice: {
        version: cfg.notice.version,
        lines: noticeLines,
      },
    };
  }

  async joinRoom(
    rawCodeOrId: string,
    rawAuthHeader: string | string[] | undefined,
    dto: JoinRoomDto,
  ) {
    const cfg = await this.roomConfigService.getSettings();
    const expectedNotice = cfg.notice.version;
    const suppliedNotice = dto.accept_notice_version ?? dto.accepted_notice_version;

    if (!suppliedNotice || suppliedNotice !== expectedNotice) {
      if (dto.accept_notice_version !== undefined || dto.runner_name !== undefined) {
        throw AppException.noticeRequired(expectedNotice);
      }
      throw AppException.noticeNotAccepted(expectedNotice);
    }

    const rawName = dto.runner_name ?? dto.name ?? '';
    const nameCheck = validateMemberName(rawName, cfg.runner_name.min, cfg.runner_name.max);
    if (!nameCheck.valid) {
      throw AppException.validationFailed(nameCheck.reason, [
        { field: 'runner_name', rule: 'LENGTH', message: nameCheck.reason },
      ]);
    }

    const trimmedInput = rawCodeOrId.trim();
    const isByRoomId = trimmedInput.startsWith('rm_');
    const normalizedCode = isByRoomId ? '' : normalizeRoomCode(trimmedInput);
    if (!isByRoomId && !isValidRoomCode(normalizedCode, cfg.code_length)) {
      throw AppException.roomNotFound();
    }

    let subject: RequestSubject;
    let guestToken: string | undefined;

    const bearerToken = this.jwtVerifier.extractBearerToken(rawAuthHeader);
    if (bearerToken) {
      subject = await this.jwtVerifier.verifyToken(bearerToken);
    } else {
      const deviceId = dto.device_id ?? generateGuestDeviceId();
      const guest = await this.identityClient.createGuest(deviceId);
      subject = {
        sub: guest.guestId,
        sub_type: 'guest',
        premium: false,
      };
      guestToken = guest.accessToken;
    }

    try {
      const result = await this.txHelper.runInTransaction(async (tx) => {
        const room = isByRoomId
          ? await this.lockRoomById(tx, trimmedInput)
          : await this.lockRoomByCode(tx, normalizedCode);

        if (!room) {
          throw isByRoomId ? AppException.roomNotFound() : AppException.notFound('Room');
        }

        const now = new Date();
        const effectiveStatus = deriveRoomStatus(
          room.status as RoomStatus,
          room.go_at,
          now,
          room.mode as RoomMode,
          room.target_value,
        );
        if (effectiveStatus !== 'lobby') {
          throw AppException.roomLocked('Room is no longer in lobby.');
        }

        // Prevent a runner from joining a second open room concurrently
        const otherOpenMembership = await tx.member.findFirst({
          where: {
            subject_id: subject.sub,
            room_id: { not: room.id },
            left_at: null,
            removed: false,
            room: { status: { in: ['lobby', 'countdown', 'live'] } },
          },
          include: { room: true },
        });
        if (otherOpenMembership) {
          const otherStatus = deriveRoomStatus(
            otherOpenMembership.room.status as RoomStatus,
            otherOpenMembership.room.go_at,
            now,
            otherOpenMembership.room.mode as RoomMode,
            otherOpenMembership.room.target_value,
          );
          if (otherStatus === 'lobby' || otherStatus === 'countdown' || otherStatus === 'live') {
            throw AppException.alreadyInRoom(
              otherOpenMembership.room_id,
              'Runner is already in another active room.',
            );
          }
        }

        const allMembers = await tx.member.findMany({
          where: { room_id: room.id },
          orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
        });

        const wasRemoved = allMembers.some((m) => m.subject_id === subject.sub && m.removed);
        if (wasRemoved) {
          throw AppException.forbidden('You were removed from this room.');
        }

        const activeMembers = allMembers.filter((m) => m.left_at === null && !m.removed);
        const alreadyActive = activeMembers.find((m) => m.subject_id === subject.sub);
        if (alreadyActive) {
          return {
            room,
            member: alreadyActive,
            activeMembers,
            eventVersion: room.event_version,
            joinedNew: false,
            now,
          };
        }

        if (activeMembers.length >= room.slots) {
          throw AppException.roomFull();
        }

        if (
          isNameTaken(
            nameCheck.name,
            activeMembers.map((m) => m.name),
          )
        ) {
          throw AppException.nameTaken();
        }

        const color = pickNextColor(
          activeMembers.map((m) => m.color),
          activeMembers.length,
        );

        const member = await tx.member.create({
          data: {
            id: generateMemberId(),
            room_id: room.id,
            subject_id: subject.sub,
            subject_type: subject.sub_type,
            name: nameCheck.name,
            color,
            premium: subject.premium,
            connected: true,
            last_seen_at: now,
            notice_version: suppliedNotice,
            notice_accepted_at: now,
          },
        });

        if (tx.roomNoticeAcceptance) {
          await tx.roomNoticeAcceptance.upsert({
            where: {
              subject_id_version: {
                subject_id: subject.sub,
                version: suppliedNotice,
              },
            },
            create: {
              id: generateNoticeAcceptanceId(),
              subject_id: subject.sub,
              version: suppliedNotice,
              accepted_at: now,
            },
            update: { accepted_at: now },
          });
        }

        const eventVersion = await this.recordRoomEventInTx(tx, room.id, 'runner_joined', now, {
          room_id: room.id,
          runner: {
            runner_id: member.id,
            display_name: member.name,
            initial: extractInitial(member.name),
            is_host: member.id === room.host_member_id,
            is_guest: member.subject_type === 'guest',
            live_positions: member.subject_type !== 'guest',
            color_key: colorKeyForColor(member.color),
            color: member.color,
            joined_at: member.joined_at.toISOString(),
          },
        });

        return {
          room: { ...room, event_version: eventVersion },
          member,
          activeMembers: [...activeMembers, member],
          eventVersion,
          joinedNew: true,
          now,
        };
      });

      const snapshot = await this.syncRedisState(result.room, result.activeMembers);
      if (result.joinedNew) {
        await this.redis.publishRoomFanout({
          roomId: result.room.id,
          channel: 'main',
          payload: {
            type: 'runner_joined',
            room_id: result.room.id,
            version: result.eventVersion,
            server_now_ms: result.now.getTime(),
            runner: {
              runner_id: result.member.id,
              display_name: result.member.name,
              initial: extractInitial(result.member.name),
              is_host: result.member.id === result.room.host_member_id,
              is_guest: result.member.subject_type === 'guest',
              live_positions: result.member.subject_type !== 'guest',
              color_key: colorKeyForColor(result.member.color),
              color: result.member.color,
              joined_at: result.member.joined_at.toISOString(),
            },
          },
        });
      }
      await this.publishLobbySnapshot(snapshot, cfg, result.now);

      if (result.member.subject_type === 'guest') {
        await this.redis.publishRoomFanout({
          roomId: result.room.id,
          channel: 'control',
          closeCode: WS_CLOSE_FORBIDDEN,
          closeReason: 'Guest joined; paths channel unavailable for results_only rooms.',
        });
      }

      return this.buildRoomStatePayload(
        result.room,
        result.activeMembers,
        subject.sub,
        cfg,
        result.now,
        { guestToken },
      );
    } catch (err) {
      if (isPrismaUniqueError(err, 'name')) {
        throw AppException.nameTaken();
      }
      throw err;
    }
  }

  async getRoom(roomId: string, subject: RequestSubject) {
    const cfg = await this.roomConfigService.getSettings();
    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
      include: {
        members: {
          orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
        },
      },
    });

    if (!room) {
      throw AppException.notFound('Room');
    }

    const now = new Date();
    const activeMembers = room.members.filter((m) => m.left_at === null && !m.removed);
    const effectiveStatus = await this.reconcileClockStatus(room, activeMembers, now);

    if (!this.canMemberReadRoom(room, room.members, subject.sub, effectiveStatus)) {
      throw AppException.notFound('Room');
    }

    return this.buildRoomStatePayload(
      { ...room, status: effectiveStatus },
      activeMembers,
      subject.sub,
      cfg,
      now,
    );
  }

  async updateRoom(roomId: string, subject: RequestSubject, dto: UpdateRoomDto) {
    const cfg = await this.roomConfigService.getSettings();
    const result = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (!room) {
        throw AppException.notFound('Room');
      }

      const activeMembers = await tx.member.findMany({
        where: { room_id: room.id, left_at: null, removed: false },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });

      const caller = activeMembers.find((m) => m.subject_id === subject.sub);
      if (!caller) {
        throw AppException.notFound('Room');
      }
      if (caller.id !== room.host_member_id) {
        throw AppException.notHost('Only the host can update room settings.');
      }

      const now = new Date();
      const effectiveStatus = deriveRoomStatus(
        room.status as RoomStatus,
        room.go_at,
        now,
        room.mode as RoomMode,
        room.target_value,
      );
      if (effectiveStatus !== 'lobby') {
        throw AppException.roomLocked('Room settings cannot be changed after start.');
      }

      const slotCheck = validateSlotUpdate(
        dto.slots,
        activeMembers.length,
        cfg.slots.min,
        cfg.slots.max,
      );
      if (!slotCheck.valid) {
        if (slotCheck.code === 'SLOTS_BELOW_JOINED') {
          throw AppException.slotsBelowJoined(activeMembers.length);
        }
        if (dto.slots < cfg.slots.min) {
          throw AppException.slotsTooLow(activeMembers.length, cfg.slots.min);
        }
        throw AppException.validationFailed(slotCheck.reason);
      }

      const updatedRoom = await tx.room.update({
        where: { id: room.id },
        data: { slots: dto.slots, last_activity_at: now },
      });

      const eventVersion = await this.recordRoomEventInTx(tx, room.id, 'slots_changed', now, {
        room_id: room.id,
        slots: updatedRoom.slots,
        joined: activeMembers.length,
      });

      return {
        room: { ...updatedRoom, event_version: eventVersion },
        activeMembers,
        eventVersion,
        now,
      };
    });

    const snapshot = await this.syncRedisState(result.room, result.activeMembers);
    const canStart = canStartRoom(
      result.activeMembers.length,
      result.room.slots,
      result.room.status as RoomStatus,
      {
        minSlots: cfg.slots.min,
        maxSlots: cfg.slots.max,
        requireFullToStart: cfg.require_full_to_start,
      },
    );

    await this.redis.publishRoomFanout({
      roomId: result.room.id,
      channel: 'main',
      payload: {
        type: 'slots_changed',
        room_id: result.room.id,
        version: result.eventVersion,
        slots: result.room.slots,
        joined: result.activeMembers.length,
        can_start: canStart,
        server_now_ms: result.now.getTime(),
      },
    });
    await this.publishLobbySnapshot(snapshot, cfg, result.now);

    return this.buildRoomStatePayload(
      result.room,
      result.activeMembers,
      subject.sub,
      cfg,
      result.now,
    );
  }

  async removeMember(roomId: string, targetMemberId: string, subject: RequestSubject) {
    const cfg = await this.roomConfigService.getSettings();
    const result = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (!room) {
        throw AppException.notFound('Room');
      }

      const activeMembers = await tx.member.findMany({
        where: { room_id: room.id, left_at: null, removed: false },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });

      const caller = activeMembers.find((m) => m.subject_id === subject.sub);
      if (!caller) {
        throw AppException.notFound('Room');
      }
      if (caller.id !== room.host_member_id) {
        throw AppException.notHost('Only the host can remove members.');
      }

      const now = new Date();
      const effectiveStatus = deriveRoomStatus(
        room.status as RoomStatus,
        room.go_at,
        now,
        room.mode as RoomMode,
        room.target_value,
      );
      if (effectiveStatus !== 'lobby') {
        throw AppException.roomLocked('Members cannot be removed after start.');
      }

      if (targetMemberId === room.host_member_id) {
        throw AppException.cannotRemoveSelf();
      }

      const target = activeMembers.find((m) => m.id === targetMemberId);
      if (!target) {
        throw AppException.notFound('Member');
      }

      await tx.member.update({
        where: { id: target.id },
        data: { removed: true, left_at: now, connected: false },
      });

      const remaining = activeMembers.filter((m) => m.id !== target.id);
      const reason = 'Removed from room by host.';
      const eventVersion = await this.recordRoomEventInTx(tx, room.id, 'runner_removed', now, {
        room_id: room.id,
        runner_id: targetMemberId,
        reason,
      });

      return {
        room: { ...room, event_version: eventVersion },
        remaining,
        targetName: target.name,
        reason,
        eventVersion,
        now,
      };
    });

    const snapshot = await this.syncRedisState(result.room, result.remaining);
    await this.redis.publishRoomFanout({
      roomId: result.room.id,
      channel: 'main',
      payload: {
        type: 'runner_removed',
        room_id: result.room.id,
        version: result.eventVersion,
        runner_id: targetMemberId,
        display_name: result.targetName,
        reason: result.reason,
        server_now_ms: result.now.getTime(),
      },
    });
    await this.redis.publishRoomFanout({
      roomId: result.room.id,
      channel: 'control',
      closeMemberIds: [targetMemberId],
      closeCode: WS_CLOSE_FORBIDDEN,
      closeReason: result.reason,
    });
    await this.publishLobbySnapshot(snapshot, cfg, result.now);

    const joined = result.remaining.length;
    return {
      room_id: result.room.id,
      removed_member_id: targetMemberId,
      removed_runner_id: targetMemberId,
      joined,
      slots: result.room.slots,
      can_start: canStartRoom(joined, result.room.slots, result.room.status as RoomStatus, {
        minSlots: cfg.slots.min,
        maxSlots: cfg.slots.max,
        requireFullToStart: cfg.require_full_to_start,
      }),
      version: result.eventVersion,
    };
  }

  async leaveRoom(roomId: string, subject: RequestSubject, dto?: LeaveRoomDto) {
    const cfg = await this.roomConfigService.getSettings();
    const result = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (!room) {
        throw AppException.notFound('Room');
      }

      const allMembers = await tx.member.findMany({
        where: { room_id: room.id },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });

      const activeMembers = allMembers.filter((m) => m.left_at === null && !m.removed);
      const caller = activeMembers.find((m) => m.subject_id === subject.sub);

      if (!caller) {
        const previousMember = allMembers.find((m) => m.subject_id === subject.sub && !m.removed);
        if (!previousMember) {
          throw AppException.notFound('Room');
        }
        const existingResult = await tx.result.findUnique({
          where: { room_id_member_id: { room_id: room.id, member_id: previousMember.id } },
        });
        const leftDuringLiveRace =
          Boolean(existingResult?.left_early) ||
          (room.go_at !== null &&
            previousMember.left_at !== null &&
            previousMember.left_at >= room.go_at);
        return {
          alreadyLeft: true as const,
          room,
          remaining: activeMembers,
          liveMembersSnapshot: allMembers.filter(
            (m) =>
              !m.removed &&
              (m.left_at === null || (room.go_at !== null && m.left_at >= room.go_at)),
          ),
          leftMemberId: previousMember.id,
          leftMemberSubjectType: previousMember.subject_type as SubjectType,
          effectiveStatus: room.status as RoomStatus,
          leftDuringLiveRace,
          newHostName: null as string | null,
          hostTransferred: false,
          closedRoom: false,
          eventVersion: room.event_version,
          existingResult,
          now: previousMember.left_at ?? new Date(),
        };
      }

      const now = new Date();
      const effectiveStatus = deriveRoomStatus(
        room.status as RoomStatus,
        room.go_at,
        now,
        room.mode as RoomMode,
        room.target_value,
        cfg.race_timeout_s,
        room.finish_grace_until,
      );

      await tx.member.update({
        where: { id: caller.id },
        data: { left_at: now, connected: false, disconnected_at: now },
      });

      const remaining = activeMembers.filter((m) => m.id !== caller.id);
      const isLiveRaceLeave =
        effectiveStatus === 'live' ||
        (effectiveStatus === 'countdown' && room.go_at !== null && now >= room.go_at);

      if (isLiveRaceLeave) {
        const existingResult = await tx.result.findUnique({
          where: { room_id_member_id: { room_id: room.id, member_id: caller.id } },
        });
        const redisProg = await this.redis.getMemberProgress(room.id, caller.id);
        const partialDistanceM = Math.max(
          existingResult?.distance_m ?? 0,
          redisProg?.distance_m ?? 0,
          dto?.distance_m ?? 0,
        );
        await tx.result.upsert({
          where: { room_id_member_id: { room_id: room.id, member_id: caller.id } },
          create: {
            room_id: room.id,
            member_id: caller.id,
            distance_m: partialDistanceM,
            finish_s: null,
            left_early: true,
          },
          update: {
            distance_m: partialDistanceM,
            finish_s: null,
            left_early: true,
          },
        });
      }

      let nextHostId = room.host_member_id;
      let nextStatus: RoomStatus = effectiveStatus;
      let finishedAt = room.finished_at;
      let closedAt = room.closed_at;
      let closedReason = room.closed_reason;
      let hostTransferred = false;
      let newHostName: string | null = null;
      let closedRoom = false;

      if (remaining.length === 0 && effectiveStatus === 'lobby') {
        nextHostId = null;
        nextStatus = 'cancelled';
        finishedAt = now;
        closedAt = now;
        closedReason = 'empty';
        closedRoom = true;
      } else if (room.host_member_id === caller.id) {
        nextHostId = selectNextHost(
          remaining.map((m) => ({
            id: m.id,
            subjectId: m.subject_id,
            subjectType: m.subject_type as SubjectType,
            joinedAt: m.joined_at,
            leftAt: m.left_at,
            removed: m.removed,
          })),
          caller.id,
        );

        if (nextHostId) {
          hostTransferred = true;
          newHostName = remaining.find((m) => m.id === nextHostId)?.name ?? null;
        } else if (effectiveStatus === 'lobby') {
          nextStatus = 'cancelled';
          finishedAt = now;
          closedAt = now;
          closedReason = 'empty';
          closedRoom = true;
        }
      }

      const updatedRoom = await tx.room.update({
        where: { id: room.id },
        data: {
          host_member_id: nextHostId,
          status: nextStatus === 'finished' ? room.status : nextStatus,
          finished_at: finishedAt,
          closed_at: closedAt,
          closed_reason: closedReason,
          last_activity_at: now,
        },
      });

      let eventVersion = await this.recordRoomEventInTx(tx, room.id, 'runner_left', now, {
        room_id: room.id,
        runner_id: caller.id,
      });

      if (hostTransferred && nextHostId) {
        eventVersion = await this.recordRoomEventInTx(tx, room.id, 'host_changed', now, {
          room_id: room.id,
          new_host_runner_id: nextHostId,
          new_host_name: newHostName ?? 'Host',
        });
      }

      if (closedRoom) {
        eventVersion = await this.recordRoomEventInTx(tx, room.id, 'room.closed', now, {
          room_id: room.id,
          reason: closedReason ?? 'empty',
        });
      }

      const updatedMembersForSnapshot = allMembers
        .filter(
          (m) =>
            !m.removed &&
            (m.id === caller.id ||
              m.left_at === null ||
              (room.go_at !== null && m.left_at >= room.go_at)),
        )
        .map((m) =>
          m.id === caller.id ? { ...m, left_at: now, connected: false, disconnected_at: now } : m,
        );

      return {
        alreadyLeft: false as const,
        room: { ...updatedRoom, event_version: eventVersion },
        remaining,
        liveMembersSnapshot: updatedMembersForSnapshot,
        leftMemberId: caller.id,
        leftMemberSubjectType: caller.subject_type as SubjectType,
        effectiveStatus,
        isLiveRaceLeave,
        newHostName,
        hostTransferred,
        closedRoom,
        eventVersion,
        now,
      };
    });

    if (result.alreadyLeft) {
      const existingActivityId = result.existingResult?.activity_id ?? null;
      let activityId = existingActivityId;
      let distanceM = result.existingResult?.distance_m ?? 0;
      let partialSaveStatus: 'saved' | 'failed' | 'not_applicable' = !result.leftDuringLiveRace
        ? 'not_applicable'
        : existingActivityId
          ? 'saved'
          : 'failed';
      let partialSaveError: { code: string; message: string; retryable: boolean } | null = null;

      if (result.leftDuringLiveRace && !existingActivityId) {
        const retried = await this.persistPartialLeaveActivity({
          room: result.room,
          memberId: result.leftMemberId,
          subjectId: subject.sub,
          subjectType: result.leftMemberSubjectType,
          endedAt: result.now,
          dto,
          existingDistanceM: distanceM,
        });
        activityId = retried.activity_id;
        distanceM = retried.distance_m;
        partialSaveStatus = retried.partial_save_status;
        partialSaveError = retried.partial_save_error;
      }

      return {
        room_id: result.room.id,
        left_member_id: result.leftMemberId,
        host_member_id: result.room.host_member_id,
        status: result.room.status as RoomStatus,
        already_left: true,
        left: true,
        activity_id: activityId,
        distance_m: distanceM,
        partial_save_status: partialSaveStatus,
        partial_save_error: partialSaveError,
      };
    }

    let partialActivityId: string | null = null;
    let partialDistanceM = 0;
    let partialSaveStatus: 'saved' | 'failed' | 'not_applicable' = 'not_applicable';
    let partialSaveError: { code: string; message: string; retryable: boolean } | null = null;

    if (result.isLiveRaceLeave) {
      const saved = await this.persistPartialLeaveActivity({
        room: result.room,
        memberId: result.leftMemberId,
        subjectId: subject.sub,
        subjectType: result.leftMemberSubjectType,
        endedAt: result.now,
        dto,
        existingDistanceM: 0,
      });
      partialActivityId = saved.activity_id;
      partialDistanceM = saved.distance_m;
      partialSaveStatus = saved.partial_save_status;
      partialSaveError = saved.partial_save_error;
    }

    const membersForRedis =
      result.effectiveStatus === 'lobby' || result.room.status === 'cancelled'
        ? result.remaining
        : result.liveMembersSnapshot;
    const snapshot = await this.syncRedisState(result.room, membersForRedis);

    if (result.room.status === 'cancelled') {
      await this.redis.publishRoomFanout({
        roomId: result.room.id,
        channel: 'main',
        payload: {
          type: 'room.closed',
          room_id: result.room.id,
          version: result.eventVersion,
          reason: result.room.closed_reason ?? 'empty',
          server_now_ms: result.now.getTime(),
        },
      });
      await this.redis.expireRoomKeysAfterFinish(
        result.room.id,
        result.remaining.map((m) => m.id),
      );
      await this.redis.publishRoomFanout({
        roomId: result.room.id,
        channel: 'control',
        closeMemberIds: [result.leftMemberId, ...result.remaining.map((m) => m.id)],
        closeCode: WS_CLOSE_FORBIDDEN,
        closeReason: 'Room closed.',
      });
    } else if (result.room.status === 'lobby') {
      await this.redis.publishRoomFanout({
        roomId: result.room.id,
        channel: 'control',
        closeMemberIds: [result.leftMemberId],
        closeCode: WS_CLOSE_FORBIDDEN,
        closeReason: 'Left room.',
      });
      await this.redis.publishRoomFanout({
        roomId: result.room.id,
        channel: 'main',
        payload: {
          type: 'runner_left',
          room_id: result.room.id,
          version: result.hostTransferred ? result.eventVersion - 1 : result.eventVersion,
          runner_id: result.leftMemberId,
          server_now_ms: result.now.getTime(),
        },
      });
      if (result.hostTransferred && result.room.host_member_id) {
        await this.redis.publishRoomFanout({
          roomId: result.room.id,
          channel: 'main',
          payload: {
            type: 'host_changed',
            room_id: result.room.id,
            version: result.eventVersion,
            new_host_runner_id: result.room.host_member_id,
            new_host_name: result.newHostName ?? 'Host',
            server_now_ms: result.now.getTime(),
          },
        });
      }
      await this.publishLobbySnapshot(snapshot, cfg, result.now);
    } else {
      await this.redis.setMemberPresence(result.room.id, result.leftMemberId, {
        state: 'left',
        connected: false,
        last_seen_ms: Date.now(),
      });
      await this.redis.publishRoomFanout({
        roomId: result.room.id,
        channel: 'main',
        payload: {
          type: 'member_state',
          room_id: result.room.id,
          member_id: result.leftMemberId,
          state: 'left',
          distance_m: partialDistanceM,
          server_time: new Date().toISOString(),
        },
      });
      if (result.room.live_mode === 'live') {
        const [allProgress, allPresence] = await Promise.all([
          this.redis.getAllProgress(result.room.id),
          this.redis.getAllPresence(result.room.id),
        ]);
        const wsVersion = await this.redis.nextWsVersion(result.room.id, result.eventVersion);
        const runners = buildEnrichedRunners({
          mode: result.room.mode as RoomMode,
          targetValue: result.room.target_value,
          goAtMs: result.room.go_at ? result.room.go_at.getTime() : null,
          serverNowMs: result.now.getTime(),
          runners: snapshot.members.map((m) => ({
            runner_id: m.id,
            display_name: m.name,
            color: m.color,
            distance_m: allProgress[m.id]?.distance_m ?? 0,
            finish_s: allProgress[m.id]?.finish_s ?? null,
            left_at: m.left_at,
            connected: allPresence[m.id]?.connected ?? m.connected ?? true,
          })),
        });
        await this.redis.publishRoomFanout({
          roomId: result.room.id,
          channel: 'main',
          payload: {
            type: 'standings',
            room_id: result.room.id,
            version: wsVersion,
            server_time: result.now.toISOString(),
            server_now_ms: result.now.getTime(),
            race: buildRaceMeta(
              result.room.mode as RoomMode,
              result.room.target_value,
              result.effectiveStatus,
            ),
            me_runner_id: null,
            runners,
          },
        });
      }
      await this.syncDisconnectFinishGrace(result.room.id);
    }

    const latestRoom = await this.prisma.room.findUnique({ where: { id: result.room.id } });
    return {
      room_id: result.room.id,
      left_member_id: result.leftMemberId,
      host_member_id: latestRoom?.host_member_id ?? result.room.host_member_id,
      status: (latestRoom?.status ?? result.room.status) as RoomStatus,
      already_left: false,
      left: true,
      activity_id: partialActivityId,
      distance_m: partialDistanceM,
      partial_save_status: partialSaveStatus,
      partial_save_error: partialSaveError,
    };
  }

  private async persistPartialLeaveActivity(params: {
    room: { id: string; go_at: Date | null; created_at: Date };
    memberId: string;
    subjectId: string;
    subjectType: SubjectType;
    endedAt: Date;
    dto?: LeaveRoomDto;
    existingDistanceM: number;
  }): Promise<{
    activity_id: string | null;
    distance_m: number;
    partial_save_status: 'saved' | 'failed';
    partial_save_error: { code: string; message: string; retryable: boolean } | null;
  }> {
    const [progress, pathPoints] = await Promise.all([
      this.redis.getMemberProgress(params.room.id, params.memberId),
      this.redis.getMemberPathPoints(params.room.id, params.memberId),
    ]);
    const partialDistanceM = Math.max(
      params.existingDistanceM,
      progress?.distance_m ?? 0,
      params.dto?.distance_m ?? 0,
    );
    const startedAt = params.room.go_at ?? params.room.created_at;
    const elapsedS = Math.max(
      0,
      Math.round((params.endedAt.getTime() - startedAt.getTime()) / 1000),
    );
    const durationS =
      typeof params.dto?.duration_s === 'number' && Number.isFinite(params.dto.duration_s)
        ? Math.max(0, Math.round(params.dto.duration_s))
        : elapsedS;

    if (!this.activityClient) {
      return {
        activity_id: null,
        distance_m: partialDistanceM,
        partial_save_status: 'failed',
        partial_save_error: {
          code: 'PARTIAL_SAVE_UNAVAILABLE',
          message: 'Activity service client is not configured.',
          retryable: false,
        },
      };
    }

    const payload = {
      owner_id: params.subjectId,
      owner_type: params.subjectType,
      client_run_id: `room-leave-${params.room.id}-${params.memberId}`,
      room_id: params.room.id,
      activity_type: 'run' as const,
      started_at: startedAt.toISOString(),
      ended_at: params.endedAt.toISOString(),
      duration_s: durationS,
      distance_m: partialDistanceM,
      track: pathPoints.length > 0 ? pathPoints : undefined,
    };

    const outcome =
      typeof this.activityClient.saveRoomPartialWithResult === 'function'
        ? await this.activityClient.saveRoomPartialWithResult(payload)
        : await this.activityClient.saveRoomPartial(payload).then((res) =>
            res
              ? { ok: true as const, data: res }
              : {
                  ok: false as const,
                  code: 'PARTIAL_SAVE_FAILED',
                  message: 'Failed saving partial room activity.',
                  retryable: true,
                },
          );

    if (outcome.ok) {
      await this.prisma.result.updateMany({
        where: { room_id: params.room.id, member_id: params.memberId },
        data: {
          distance_m: partialDistanceM,
          activity_id: outcome.data.activity_id,
          activity_status: outcome.data.status,
          left_early: true,
        },
      });
      return {
        activity_id: outcome.data.activity_id,
        distance_m: partialDistanceM,
        partial_save_status: 'saved',
        partial_save_error: null,
      };
    }

    return {
      activity_id: null,
      distance_m: partialDistanceM,
      partial_save_status: 'failed',
      partial_save_error: {
        code: outcome.code,
        message: outcome.message,
        retryable: outcome.retryable,
      },
    };
  }

  async startRoom(roomId: string, subject: RequestSubject, idempotencyKeyHeader?: string) {
    const cfg = await this.roomConfigService.getSettings();
    const countdownMs = Math.max(1000, cfg.countdown_seconds * 1000);
    const trimmedKey = typeof idempotencyKeyHeader === 'string' ? idempotencyKeyHeader.trim() : '';

    const result = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (!room) {
        throw AppException.notFound('Room');
      }

      if (trimmedKey.length > 0 && tx.roomIdempotencyKey) {
        const existingKey = await tx.roomIdempotencyKey.findUnique({
          where: {
            scope_subject_id_idempotency_key: {
              scope: 'start_room',
              subject_id: subject.sub,
              idempotency_key: trimmedKey,
            },
          },
        });
        if (existingKey) {
          if (existingKey.room_id !== roomId) {
            throw AppException.idempotencyConflict();
          }
          return {
            replayResponse: existingKey.response_json as Record<string, unknown>,
            startedNew: false as const,
          };
        }
      }

      const activeMembers = await tx.member.findMany({
        where: { room_id: room.id, left_at: null, removed: false },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });

      const caller = activeMembers.find((m) => m.subject_id === subject.sub);
      if (!caller) {
        throw AppException.notFound('Room');
      }
      if (caller.id !== room.host_member_id) {
        throw AppException.notHost('Only the host can start the race.');
      }

      const now = new Date();
      const effectiveStatus = deriveRoomStatus(
        room.status as RoomStatus,
        room.go_at,
        now,
        room.mode as RoomMode,
        room.target_value,
      );

      // Idempotent start if already in countdown
      if (effectiveStatus === 'countdown' && room.go_at) {
        const replayResponse = {
          room_id: room.id,
          status: 'countdown' as const,
          live_mode: room.live_mode as LiveMode,
          live_positions_mode: room.live_mode as LiveMode,
          go_at: room.go_at.toISOString(),
          server_time: now.toISOString(),
          start_at_ms: room.go_at.getTime(),
          server_now_ms: now.getTime(),
          seconds: cfg.countdown_seconds,
          version: room.event_version,
          replayed: true,
        };
        return { replayResponse, startedNew: false as const };
      }

      if (effectiveStatus !== 'lobby') {
        throw AppException.roomAlreadyStarted('Race has already started or ended.');
      }

      if (
        !canStartRoom(activeMembers.length, room.slots, 'lobby', {
          minSlots: cfg.slots.min,
          maxSlots: cfg.slots.max,
          requireFullToStart: cfg.require_full_to_start,
        })
      ) {
        throw AppException.roomNotFull();
      }

      const goAt = computeGoAt(now, countdownMs);
      const liveMode = decideLiveMode(
        activeMembers.map((m) => ({ subjectType: m.subject_type as SubjectType })),
      );

      const updatedRoom = await tx.room.update({
        where: { id: room.id },
        data: {
          status: 'countdown',
          go_at: goAt,
          live_mode: liveMode,
          last_activity_at: now,
        },
      });

      const eventVersion = await this.recordRoomEventInTx(tx, room.id, 'room.countdown', now, {
        room_id: room.id,
        start_at_ms: goAt.getTime(),
        server_now_ms: now.getTime(),
        seconds: cfg.countdown_seconds,
        go_at: goAt.toISOString(),
        live_mode: liveMode,
      });

      const responsePayload = {
        room_id: updatedRoom.id,
        status: 'countdown' as const,
        live_mode: liveMode,
        live_positions_mode: liveMode,
        go_at: goAt.toISOString(),
        server_time: now.toISOString(),
        start_at_ms: goAt.getTime(),
        server_now_ms: now.getTime(),
        seconds: cfg.countdown_seconds,
        version: eventVersion,
      };

      if (trimmedKey.length > 0 && tx.roomIdempotencyKey) {
        await tx.roomIdempotencyKey.create({
          data: {
            scope: 'start_room',
            subject_id: subject.sub,
            idempotency_key: trimmedKey,
            request_hash: roomId,
            room_id: room.id,
            response_json: responsePayload as unknown as Prisma.InputJsonValue,
            created_at: now,
          },
        });
      }

      return {
        startedNew: true as const,
        room: { ...updatedRoom, event_version: eventVersion },
        activeMembers,
        serverTime: now,
        goAt,
        liveMode,
        eventVersion,
        responsePayload,
      };
    });

    if (!result.startedNew) {
      return result.replayResponse;
    }

    await this.syncRedisState(result.room, result.activeMembers);
    const nowMs = result.serverTime.getTime();
    for (const m of result.activeMembers) {
      const existingPresence = await this.redis.getMemberPresence(result.room.id, m.id);
      await this.redis.setMemberPresence(result.room.id, m.id, {
        state: 'active',
        connected: existingPresence?.connected ?? false,
        last_seen_ms: nowMs,
      });
    }
    if (result.liveMode === 'results_only') {
      await this.redis.publishRoomFanout({
        roomId: result.room.id,
        channel: 'control',
        closeCode: WS_CLOSE_FORBIDDEN,
        closeReason: 'Paths channel unavailable in results_only rooms.',
      });
    }

    // Legacy `countdown` payload + `room.countdown` versioned event
    await this.redis.publishRoomFanout({
      roomId: result.room.id,
      channel: 'main',
      payload: {
        type: 'countdown',
        room_id: result.room.id,
        version: result.eventVersion,
        go_at: result.goAt.toISOString(),
        server_time: result.serverTime.toISOString(),
        start_at_ms: result.goAt.getTime(),
        server_now_ms: nowMs,
        seconds: cfg.countdown_seconds,
        live_mode: result.liveMode,
        live_positions_mode: result.liveMode,
      },
    });
    await this.redis.publishRoomFanout({
      roomId: result.room.id,
      channel: 'main',
      payload: {
        type: 'room.countdown',
        room_id: result.room.id,
        version: result.eventVersion,
        start_at_ms: result.goAt.getTime(),
        server_now_ms: nowMs,
        seconds: cfg.countdown_seconds,
        go_at: result.goAt.toISOString(),
        live_positions_mode: result.liveMode,
      },
    });

    this.scheduleCountdownTransition(result.room.id, result.goAt);
    if (result.room.mode === 'timed') {
      this.scheduleTimedFinish(
        result.room.id,
        computeTimedEndAt(result.goAt, result.room.target_value),
      );
    } else if (cfg.race_timeout_s > 0) {
      this.scheduleTimedFinish(
        result.room.id,
        new Date(result.goAt.getTime() + cfg.race_timeout_s * 1000),
      );
    }

    return result.responsePayload;
  }

  async finishMember(
    roomId: string,
    subject: RequestSubject,
    dto: FinishRoomDto,
    traceId = '',
    idempotencyKeyHeader?: string,
  ) {
    const cfg = await this.roomConfigService.getSettings();
    const trimmedKey = typeof idempotencyKeyHeader === 'string' ? idempotencyKeyHeader.trim() : '';
    const requestedActivityId =
      typeof dto.activity_id === 'string' && dto.activity_id.trim().length > 0
        ? dto.activity_id.trim()
        : null;
    const finishRequestHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          room_id: roomId,
          activity_id: requestedActivityId,
          distance_m: dto.distance_m,
          duration_s: dto.duration_s,
        }),
      )
      .digest('hex');

    const out = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (!room) {
        throw AppException.notFound('Room');
      }

      if (trimmedKey.length > 0 && tx.roomIdempotencyKey) {
        const existingKey = await tx.roomIdempotencyKey.findUnique({
          where: {
            scope_subject_id_idempotency_key: {
              scope: 'finish_room',
              subject_id: subject.sub,
              idempotency_key: trimmedKey,
            },
          },
        });
        if (existingKey) {
          if (existingKey.room_id !== roomId || existingKey.request_hash !== finishRequestHash) {
            throw AppException.idempotencyConflict();
          }
          const saved = existingKey.response_json as Record<string, unknown>;
          return {
            replayed: true as const,
            replayResponse: {
              ...saved,
              results_ready: room.status === 'finished',
            },
            finalized: null as FinalizedRoomPayload | null,
            roomId: room.id,
            memberId: String(saved['member_id'] ?? ''),
            activityId:
              typeof saved['activity_id'] === 'string' ? (saved['activity_id'] as string) : null,
          };
        }
      }

      const allMembers = await tx.member.findMany({
        where: { room_id: room.id },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });

      const caller = allMembers.find(
        (m) =>
          m.subject_id === subject.sub &&
          !m.removed &&
          (m.left_at === null || (room.go_at !== null && m.left_at >= room.go_at)),
      );
      if (!caller) {
        throw AppException.notFound('Room');
      }

      const now = new Date();
      const effectiveStatus = deriveRoomStatus(
        room.status as RoomStatus,
        room.go_at,
        now,
        room.mode as RoomMode,
        room.target_value,
        cfg.race_timeout_s,
        room.finish_grace_until,
      );

      if (
        room.status === 'lobby' ||
        room.status === 'cancelled' ||
        (effectiveStatus === 'countdown' && room.go_at !== null && now < room.go_at)
      ) {
        throw AppException.roomLocked('Race has not started yet.');
      }

      const redisProg = await this.redis.getMemberProgress(room.id, caller.id);
      const existingResult = await tx.result.findUnique({
        where: { room_id_member_id: { room_id: room.id, member_id: caller.id } },
      });

      if (room.status === 'finished') {
        const allowLateAttach =
          Boolean(requestedActivityId) &&
          (!existingResult ||
            (!existingResult.left_early &&
              (!existingResult.activity_id || existingResult.activity_id === requestedActivityId)));
        const finalActivityId = existingResult?.activity_id ?? requestedActivityId;
        if (existingResult && !existingResult.activity_id && requestedActivityId) {
          await tx.result.update({
            where: { room_id_member_id: { room_id: room.id, member_id: caller.id } },
            data: { activity_id: requestedActivityId },
          });
        }
        const alreadyDistanceM =
          existingResult?.distance_m ?? redisProg?.distance_m ?? dto.distance_m;
        const alreadyFinishS = existingResult?.finish_s ?? redisProg?.finish_s ?? null;
        const responsePayload = {
          room_id: room.id,
          member_id: caller.id,
          distance_m: alreadyDistanceM,
          finish_s: alreadyFinishS,
          room_status: 'finished' as RoomStatus,
          status: (finalActivityId ? 'finished' : 'saving') as 'saving' | 'finished',
          activity_id: finalActivityId,
          results_ready: true,
        };
        if (trimmedKey.length > 0 && tx.roomIdempotencyKey) {
          await tx.roomIdempotencyKey.create({
            data: {
              scope: 'finish_room',
              subject_id: subject.sub,
              idempotency_key: trimmedKey,
              request_hash: finishRequestHash,
              room_id: room.id,
              response_json: responsePayload as unknown as Prisma.InputJsonValue,
              created_at: now,
            },
          });
        }
        return {
          replayed: false as const,
          roomId: room.id,
          memberId: caller.id,
          distanceM: alreadyDistanceM,
          finishS: alreadyFinishS,
          roomStatus: 'finished' as RoomStatus,
          activityId: finalActivityId,
          lateUploadDistanceM: allowLateAttach ? dto.distance_m : null,
          lateUploadDurationS: allowLateAttach ? dto.duration_s : null,
          resultsReady: true,
          responsePayload,
          finalized: null as FinalizedRoomPayload | null,
          graceUntil: null as Date | null,
        };
      }

      const distanceM = Math.max(redisProg?.distance_m ?? 0, dto.distance_m);
      let finishS: number | null = null;
      if (room.mode === 'distance') {
        if (redisProg?.finish_s !== null && redisProg?.finish_s !== undefined) {
          finishS = redisProg.finish_s;
        } else if (existingResult?.finish_s !== null && existingResult?.finish_s !== undefined) {
          finishS = existingResult.finish_s;
        } else if (distanceM >= room.target_value && room.go_at !== null) {
          finishS = computeDistanceFinishSeconds(now.getTime(), room.go_at.getTime());
        }
      }

      const savedActivityId = requestedActivityId ?? existingResult?.activity_id ?? null;

      await tx.result.upsert({
        where: { room_id_member_id: { room_id: room.id, member_id: caller.id } },
        create: {
          room_id: room.id,
          member_id: caller.id,
          distance_m: distanceM,
          finish_s: finishS,
          activity_id: savedActivityId,
          left_early: false,
        },
        update: {
          distance_m: distanceM,
          finish_s: finishS,
          activity_id: savedActivityId,
          left_early: false,
        },
      });

      await this.redis.setMemberProgress(room.id, caller.id, {
        distance_m: distanceM,
        updated_at_ms: now.getTime(),
        finish_s: finishS,
        rejected_jumps: redisProg?.rejected_jumps ?? 0,
        finished: true,
      });

      const nonRemoved = allMembers.filter((m) => !m.removed);
      const allResults = await tx.result.findMany({ where: { room_id: room.id } });
      const finishedSet = new Set(allResults.map((r) => r.member_id));

      const shouldFinish = shouldRoomFinish({
        mode: room.mode as RoomMode,
        goAt: room.go_at,
        targetValue: room.target_value,
        raceTimeoutS: cfg.race_timeout_s,
        finishGraceUntil: room.finish_grace_until ?? null,
        now,
        members: nonRemoved.map((m) => ({
          leftAt: m.left_at,
          removed: m.removed,
          finished: finishedSet.has(m.id),
          connected: m.connected,
        })),
      });

      let finalized: FinalizedRoomPayload | null = null;
      let graceUntil: Date | null = null;
      if (shouldFinish) {
        finalized = await this.finalizeRoomInTx(
          tx,
          room,
          nonRemoved,
          now,
          traceId,
          cfg.race_timeout_s,
        );
      } else if (room.mode === 'distance') {
        const graceDecision = evaluateDistanceFinishGrace({
          mode: 'distance',
          goAt: room.go_at,
          raceTimeoutS: cfg.race_timeout_s,
          disconnectGraceS: cfg.disconnect_finish_grace_s,
          now,
          members: nonRemoved.map((m) => ({
            leftAt: m.left_at,
            removed: m.removed,
            finished: finishedSet.has(m.id),
            connected: m.connected,
          })),
        });
        if (graceDecision.action === 'finalize_now') {
          finalized = await this.finalizeRoomInTx(
            tx,
            room,
            nonRemoved,
            now,
            traceId,
            cfg.race_timeout_s,
          );
        } else if (graceDecision.action === 'wait_grace') {
          graceUntil =
            room.finish_grace_until &&
            room.finish_grace_until.getTime() < graceDecision.graceUntil.getTime()
              ? room.finish_grace_until
              : graceDecision.graceUntil;
          await tx.room.update({
            where: { id: room.id },
            data: { finish_grace_until: graceUntil },
          });
        } else if (room.finish_grace_until) {
          await tx.room.update({
            where: { id: room.id },
            data: { finish_grace_until: null },
          });
        }
      }

      const roomStatus: RoomStatus = finalized ? 'finished' : effectiveStatus;
      const resultsReady = roomStatus === 'finished';
      const responsePayload = {
        room_id: room.id,
        member_id: caller.id,
        distance_m: distanceM,
        finish_s: finishS,
        room_status: roomStatus,
        status: (savedActivityId ? 'finished' : 'saving') as 'saving' | 'finished',
        activity_id: savedActivityId,
        results_ready: resultsReady,
      };

      if (trimmedKey.length > 0 && tx.roomIdempotencyKey) {
        await tx.roomIdempotencyKey.create({
          data: {
            scope: 'finish_room',
            subject_id: subject.sub,
            idempotency_key: trimmedKey,
            request_hash: finishRequestHash,
            room_id: room.id,
            response_json: responsePayload as unknown as Prisma.InputJsonValue,
            created_at: now,
          },
        });
      }

      return {
        replayed: false as const,
        roomId: room.id,
        memberId: caller.id,
        distanceM,
        finishS,
        roomStatus,
        activityId: savedActivityId,
        lateUploadDistanceM: null as number | null,
        lateUploadDurationS: null as number | null,
        resultsReady,
        responsePayload,
        finalized,
        graceUntil,
      };
    });

    if (out.replayed) {
      return out.replayResponse;
    }

    if (out.graceUntil && !out.finalized) {
      await this.persistGraceSnapshotAndTimer(out.roomId, out.graceUntil);
    }

    if (out.activityId && this.activityClient) {
      const fetched =
        typeof this.activityClient.fetchActivityStatus === 'function'
          ? await this.activityClient.fetchActivityStatus(out.activityId)
          : await this.activityClient
              .getActivityStatus(out.activityId)
              .then((a) =>
                a ? { kind: 'found' as const, activity: a } : { kind: 'unavailable' as const },
              );
      if (fetched.kind === 'not_found') {
        if (this.resultVerification) {
          await this.resultVerification.reconcileLiveActivityStatus({
            roomId: out.roomId,
            memberId: out.memberId,
            nextStatus: 'deleted',
            traceId,
          });
        } else {
          await this.prisma.result
            .updateMany({
              where: { room_id: out.roomId, member_id: out.memberId },
              data: { activity_status: 'deleted' },
            })
            .catch(() => undefined);
        }
      } else if (fetched.kind === 'found') {
        const nextStatus = fetched.activity.status;
        if (
          out.roomStatus === 'finished' &&
          out.lateUploadDistanceM !== null &&
          this.resultVerification
        ) {
          const updatedLate = await this.resultVerification.reconcileLateUpload({
            roomId: out.roomId,
            memberId: out.memberId,
            activityId: out.activityId,
            nextStatus:
              nextStatus === 'verified' ||
              nextStatus === 'needs_review' ||
              nextStatus === 'rejected'
                ? nextStatus
                : undefined,
            distanceM: fetched.activity.computed_distance_m ?? out.lateUploadDistanceM,
            durationS: fetched.activity.duration_s ?? out.lateUploadDurationS ?? undefined,
            endedAt: fetched.activity.ended_at ? new Date(fetched.activity.ended_at) : undefined,
            traceId,
          });
          if (updatedLate) {
            out.responsePayload = {
              ...out.responsePayload,
              distance_m: updatedLate.distance_m,
              finish_s: updatedLate.finish_s,
            };
          }
        } else if (
          this.resultVerification &&
          (nextStatus === 'verified' || nextStatus === 'needs_review' || nextStatus === 'rejected')
        ) {
          await this.resultVerification.reconcileLiveActivityStatus({
            roomId: out.roomId,
            memberId: out.memberId,
            nextStatus,
            traceId,
          });
        } else {
          await this.prisma.result
            .updateMany({
              where: { room_id: out.roomId, member_id: out.memberId },
              data: { activity_status: nextStatus },
            })
            .catch(() => undefined);
        }
      }
    } else if (
      out.activityId &&
      out.roomStatus === 'finished' &&
      out.lateUploadDistanceM !== null &&
      this.resultVerification
    ) {
      const updatedLate = await this.resultVerification.reconcileLateUpload({
        roomId: out.roomId,
        memberId: out.memberId,
        activityId: out.activityId,
        distanceM: out.lateUploadDistanceM,
        durationS: out.lateUploadDurationS ?? undefined,
        traceId,
      });
      if (updatedLate) {
        out.responsePayload = {
          ...out.responsePayload,
          distance_m: updatedLate.distance_m,
          finish_s: updatedLate.finish_s,
        };
      }
    }

    if (out.finalized) {
      await this.afterFinalize(out.finalized);
    }

    return out.responsePayload;
  }

  async getResults(roomId: string, subject: RequestSubject) {
    let room = await this.prisma.room.findUnique({
      where: { id: roomId },
      include: {
        members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!room) {
      throw AppException.notFound('Room');
    }

    const cfg = await this.roomConfigService.getSettings();
    const now = new Date();
    const activeMembers = room.members.filter((m) => m.left_at === null && !m.removed);
    const effectiveStatus = await this.reconcileClockStatus(
      room,
      activeMembers,
      now,
      cfg.race_timeout_s,
    );

    if (!this.canMemberReadRoom(room, room.members, subject.sub, effectiveStatus)) {
      throw AppException.forbidden('Only room members may view results.');
    }

    if (effectiveStatus === 'lobby' || effectiveStatus === 'cancelled') {
      throw AppException.roomNotFinished();
    }

    if (effectiveStatus === 'finished' && room.status !== 'finished') {
      room = await this.prisma.room.findUniqueOrThrow({
        where: { id: roomId },
        include: { members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] } },
      });
    }

    const mode = room.mode as RoomMode;
    const uiTarget = formatUiTarget(mode, room.target_value);
    const rankedBy: 'time' | 'distance' = mode === 'timed' ? 'distance' : 'time';
    const title = room.title ?? buildRoomTitle(mode, room.target_value);

    const goAt = room.go_at;
    const eligibleMembers = room.members.filter(
      (m) => !m.removed && (m.left_at === null || (goAt !== null && m.left_at >= goAt)),
    );
    const callerMember =
      eligibleMembers.find((m) => m.subject_id === subject.sub) ??
      room.members.find((m) => m.subject_id === subject.sub && !m.removed)!;

    let rows = await this.prisma.result.findMany({
      where: { room_id: room.id },
      include: { member: true },
      orderBy: [{ rank: 'asc' }, { member_id: 'asc' }],
    });
    const rowByMember = new Map(rows.map((r) => [r.member_id, r]));

    if (effectiveStatus !== 'finished') {
      const progressMap = await this.redis.getAllProgress(room.id);
      const adjusted = computeAdjustedRoomResults(
        mode,
        eligibleMembers.map((m) => {
          const res = rowByMember.get(m.id);
          const prog = progressMap[m.id];
          return {
            memberId: m.id,
            distanceM: Math.max(res?.distance_m ?? 0, prog?.distance_m ?? 0),
            finishS: mode === 'distance' ? (res?.finish_s ?? prog?.finish_s ?? null) : null,
            leftEarly: res ? res.left_early : m.left_at !== null,
            originalRank: res?.original_rank ?? res?.rank ?? null,
            storedRank: res?.rank ?? null,
            activityId: res?.activity_id ?? null,
            activityStatus: res?.activity_status ?? null,
          };
        }),
        this.config.tieWindowM,
      );
      const memberById = new Map(eligibleMembers.map((m) => [m.id, m]));
      const finishedSet = new Set(rows.filter((r) => !r.left_early).map((r) => r.member_id));
      const stillRunning = eligibleMembers.filter(
        (m) => m.left_at === null && !finishedSet.has(m.id),
      ).length;

      const runners = adjusted.items.map((r) => {
        const member = memberById.get(r.memberId)!;
        const runnerStatus: 'finished' | 'left' | 'dnf' = r.leftEarly
          ? 'left'
          : r.finishS !== null || finishedSet.has(r.memberId)
            ? 'finished'
            : 'dnf';
        return {
          rank: r.rank,
          original_rank: r.originalRank,
          runner_id: r.memberId,
          display_name: member.name,
          initial: extractInitial(member.name),
          color_key: colorKeyForColor(member.color),
          status: runnerStatus,
          verification_state: r.verificationState,
          finish_time_s: r.finishS,
          distance_m: r.distanceM,
          tied: r.tied,
          is_me: r.memberId === callerMember.id,
        };
      });

      const myRunner = runners.find((r) => r.is_me);
      const myRow = rowByMember.get(callerMember.id);

      return {
        room_id: room.id,
        title,
        race_type: mode,
        target: uiTarget.target,
        unit: uiTarget.unit,
        code: room.code,
        mode,
        target_value: room.target_value,
        slots: room.slots,
        status: 'pending' as const,
        ranked_by: rankedBy,
        still_running: stillRunning,
        running_count: stillRunning,
        results_version: room.results_version,
        pending_verification_count: adjusted.pendingVerificationCount,
        has_pending_verification: adjusted.pendingVerificationCount > 0,
        finished_at: null,
        runners,
        me: {
          rank: myRunner?.rank ?? null,
          original_rank: myRunner?.original_rank ?? null,
          verification_state: myRunner?.verification_state ?? null,
          activity_id: myRow?.activity_id ?? null,
          can_share: false,
          can_appeal: false,
        },
        podium_ids: [] as string[],
        rematch_prefill: {
          race_type: mode,
          target: uiTarget.target,
          slots: room.slots,
        },
        results: adjusted.items.map((r) => ({
          member_id: r.memberId,
          rank: r.rank,
          original_rank: r.originalRank,
          name: memberById.get(r.memberId)?.name ?? '',
          finish_s: r.finishS,
          distance_m: r.distanceM,
          tied: r.tied,
          left: r.leftEarly,
          verification_state: r.verificationState,
          award: r.verificationState !== 'disqualified' && r.rank === 1 ? 'WINNER' : null,
        })),
      };
    }

    const myRow = rows.find((r) => r.member_id === callerMember.id) ?? null;
    if (
      myRow?.activity_id &&
      !myRow.left_early &&
      myRow.activity_status !== 'deleted' &&
      this.activityClient
    ) {
      const fetched =
        typeof this.activityClient.fetchActivityStatus === 'function'
          ? await this.activityClient.fetchActivityStatus(myRow.activity_id)
          : await this.activityClient
              .getActivityStatus(myRow.activity_id)
              .then((a) =>
                a ? { kind: 'found' as const, activity: a } : { kind: 'unavailable' as const },
              );

      if (fetched.kind === 'not_found') {
        if (this.resultVerification) {
          await this.resultVerification.reconcileLiveActivityStatus({
            roomId: room.id,
            memberId: callerMember.id,
            nextStatus: 'deleted',
          });
        } else {
          await this.prisma.result
            .updateMany({
              where: { room_id: room.id, member_id: callerMember.id },
              data: { activity_status: 'deleted' },
            })
            .catch(() => undefined);
        }
        [room, rows] = await Promise.all([
          this.prisma.room.findUniqueOrThrow({
            where: { id: roomId },
            include: { members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] } },
          }),
          this.prisma.result.findMany({
            where: { room_id: room.id },
            include: { member: true },
            orderBy: [{ rank: 'asc' }, { member_id: 'asc' }],
          }),
        ]);
      } else if (fetched.kind === 'found' && fetched.activity.status !== myRow.activity_status) {
        const nextStatus = fetched.activity.status;
        if (
          this.resultVerification &&
          (nextStatus === 'verified' || nextStatus === 'needs_review' || nextStatus === 'rejected')
        ) {
          await this.resultVerification.reconcileLiveActivityStatus({
            roomId: room.id,
            memberId: callerMember.id,
            nextStatus,
          });
        } else {
          await this.prisma.result
            .updateMany({
              where: { room_id: room.id, member_id: callerMember.id },
              data: { activity_status: nextStatus },
            })
            .catch(() => undefined);
        }
        [room, rows] = await Promise.all([
          this.prisma.room.findUniqueOrThrow({
            where: { id: roomId },
            include: { members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] } },
          }),
          this.prisma.result.findMany({
            where: { room_id: room.id },
            include: { member: true },
            orderBy: [{ rank: 'asc' }, { member_id: 'asc' }],
          }),
        ]);
      }
    }

    const rowMapAfter = new Map(rows.map((r) => [r.member_id, r]));
    const adjusted = computeAdjustedRoomResults(
      mode,
      rows.map((r) => ({
        memberId: r.member_id,
        distanceM: r.distance_m,
        finishS: r.finish_s,
        leftEarly: r.left_early,
        originalRank: r.original_rank ?? r.rank,
        storedRank: r.rank,
        activityId: r.activity_id,
        activityStatus: r.activity_status,
      })),
      this.config.tieWindowM,
    );

    const runners = adjusted.items.map((r) => {
      const row = rowMapAfter.get(r.memberId)!;
      return {
        rank: r.rank,
        original_rank: r.originalRank,
        runner_id: r.memberId,
        display_name: row.member.name,
        initial: extractInitial(row.member.name),
        color_key: colorKeyForColor(row.member.color),
        status: r.runnerStatus,
        verification_state: r.verificationState,
        finish_time_s: r.finishS,
        distance_m: r.distanceM,
        tied: r.tied,
        is_me: r.memberId === callerMember.id,
      };
    });

    const myRunner = runners.find((r) => r.is_me);
    const updatedMyRow = rowMapAfter.get(callerMember.id) ?? null;
    const canShare = Boolean(
      updatedMyRow &&
      !updatedMyRow.left_early &&
      updatedMyRow.activity_id &&
      updatedMyRow.activity_status === 'verified',
    );
    const canAppeal = await this.resolveMyCanAppeal({
      subjectType: callerMember.subject_type,
      myRow: updatedMyRow,
      verificationState: myRunner?.verification_state ?? null,
    });
    const podiumIds = adjusted.podiumIds;

    return {
      room_id: room.id,
      title,
      race_type: mode,
      target: uiTarget.target,
      unit: uiTarget.unit,
      code: room.code,
      mode,
      target_value: room.target_value,
      slots: room.slots,
      status: 'ready' as const,
      ranked_by: rankedBy,
      still_running: 0,
      running_count: 0,
      results_version: room.results_version,
      pending_verification_count: adjusted.pendingVerificationCount,
      has_pending_verification: adjusted.pendingVerificationCount > 0,
      finished_at: room.finished_at ? room.finished_at.toISOString() : null,
      runners,
      me: {
        rank: myRunner?.rank ?? null,
        original_rank: myRunner?.original_rank ?? null,
        verification_state: myRunner?.verification_state ?? null,
        activity_id: updatedMyRow?.activity_id ?? null,
        can_share: canShare,
        can_appeal: canAppeal,
      },
      podium_ids: podiumIds,
      rematch_prefill: {
        race_type: mode,
        target: uiTarget.target,
        slots: room.slots,
      },
      results: adjusted.items.map((r) => {
        const row = rowMapAfter.get(r.memberId)!;
        return {
          member_id: r.memberId,
          rank: r.rank,
          original_rank: r.originalRank,
          name: row.member.name,
          finish_s: r.finishS,
          distance_m: r.distanceM,
          tied: r.tied,
          left: r.leftEarly,
          verification_state: r.verificationState,
          award: r.verificationState !== 'disqualified' && r.rank === 1 ? 'WINNER' : null,
        };
      }),
    };
  }

  async getPaths(roomId: string, subject: RequestSubject) {
    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
      include: {
        members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!room) {
      throw AppException.notFound('Room');
    }

    const cfg = await this.roomConfigService.getSettings();
    const now = new Date();
    const activeMembers = room.members.filter((m) => m.left_at === null && !m.removed);
    const effectiveStatus = await this.reconcileClockStatus(
      room,
      activeMembers,
      now,
      cfg.race_timeout_s,
    );

    if (!this.canMemberReadRoom(room, room.members, subject.sub, effectiveStatus)) {
      throw AppException.forbidden('Only room members may access live paths.');
    }

    const hasGuestMember = activeMembers.some((m) => m.subject_type === 'guest');
    const gate = canAccessPathsChannel({
      subjectType: subject.sub_type,
      premium: subject.premium,
      liveMode: (room.live_mode as LiveMode | null) ?? null,
      hasGuestMember,
    });
    if (!gate.allowed) {
      if (gate.code === 'PRO_REQUIRED') {
        throw AppException.proRequired(gate.reason);
      }
      throw AppException.notAvailable(gate.reason);
    }

    if (effectiveStatus !== 'live' && effectiveStatus !== 'countdown') {
      throw AppException.notAvailable('Live paths are only available while a race is active.');
    }

    const rate = await this.redis.consumeRateLimit(
      `rl:room-paths:${room.id}:${subject.sub}`,
      cfg.paths_rate_limit_per_min,
      60,
    );
    if (!rate.allowed) {
      throw AppException.rateLimited(rate.retryAfterS);
    }

    const liveMembers = room.members.filter(
      (m) => !m.removed && (m.left_at === null || (room.go_at !== null && m.left_at >= room.go_at)),
    );

    const runners = await Promise.all(
      liveMembers.map(async (m) => {
        const rawPoints = await this.redis.getMemberPathPoints(room.id, m.id);
        const points = downsamplePathPoints(rawPoints, cfg.paths_max_points);
        return {
          runner_id: m.id,
          display_name: m.name,
          color_key: colorKeyForColor(m.color),
          point_count: points.length,
          total_points: rawPoints.length,
          points,
        };
      }),
    );

    return {
      room_id: room.id,
      max_points_per_runner: cfg.paths_max_points,
      runners,
    };
  }

  async getInternalResults(roomId: string) {
    let room = await this.prisma.room.findUnique({
      where: { id: roomId },
      include: {
        members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!room) {
      throw AppException.notFound('Room');
    }

    const cfg = await this.roomConfigService.getSettings();
    const now = new Date();
    const activeMembers = room.members.filter((m) => m.left_at === null && !m.removed);
    const effectiveStatus = await this.reconcileClockStatus(
      room,
      activeMembers,
      now,
      cfg.race_timeout_s,
    );

    if (effectiveStatus !== 'finished') {
      throw AppException.roomNotFinished();
    }

    if (room.status !== 'finished') {
      room = await this.prisma.room.findUniqueOrThrow({
        where: { id: roomId },
        include: { members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] } },
      });
    }

    const rows = await this.prisma.result.findMany({
      where: { room_id: room.id },
      include: { member: true },
      orderBy: [{ rank: 'asc' }, { member_id: 'asc' }],
    });
    const rowById = new Map(rows.map((r) => [r.member_id, r]));
    const adjusted = computeAdjustedRoomResults(
      room.mode as RoomMode,
      rows.map((r) => ({
        memberId: r.member_id,
        distanceM: r.distance_m,
        finishS: r.finish_s,
        leftEarly: r.left_early,
        originalRank: r.original_rank ?? r.rank,
        storedRank: r.rank,
        activityId: r.activity_id,
        activityStatus: r.activity_status,
      })),
      this.config.tieWindowM,
    );

    return {
      room_id: room.id,
      mode: room.mode as RoomMode,
      status: 'finished' as const,
      target_value: room.target_value,
      results_version: room.results_version,
      podium_ids: adjusted.podiumIds,
      pending_verification_count: adjusted.pendingVerificationCount,
      finished_at: room.finished_at ? room.finished_at.toISOString() : null,
      results: adjusted.items.map((r) => {
        const row = rowById.get(r.memberId)!;
        return {
          member_id: r.memberId,
          subject_id: row.member.subject_id,
          subject_type: row.member.subject_type as SubjectType,
          name: row.member.name,
          rank: r.rank,
          original_rank: r.originalRank,
          distance_m: r.distanceM,
          finish_s: r.finishS,
          tied: r.tied,
          left_early: r.leftEarly,
          activity_id: r.activityId,
          activity_status: r.activityStatus,
          verification_state: r.verificationState,
        };
      }),
    };
  }

  async rematchRoom(roomId: string, subject: RequestSubject) {
    let room = await this.prisma.room.findUnique({
      where: { id: roomId },
      include: { members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] } },
    });
    if (!room) {
      throw AppException.notFound('Room');
    }

    const now = new Date();
    const activeMembers = room.members.filter((m) => m.left_at === null && !m.removed);
    const effectiveStatus = await this.reconcileClockStatus(room, activeMembers, now);

    if (room.status !== effectiveStatus && effectiveStatus === 'finished') {
      room = await this.prisma.room.findUniqueOrThrow({
        where: { id: roomId },
        include: { members: { orderBy: [{ joined_at: 'asc' }, { id: 'asc' }] } },
      });
    }

    const caller = room.members.find((m) => m.subject_id === subject.sub && !m.removed);
    if (!caller) {
      throw AppException.notFound('Room');
    }
    if (caller.id !== room.host_member_id) {
      throw AppException.notHost('Only the host can start a rematch.');
    }
    if (effectiveStatus !== 'finished') {
      throw AppException.roomLocked('Rematch is only allowed on a finished room.');
    }

    const created = await this.createRoom(subject, {
      mode: room.mode as RoomMode,
      target_value: room.target_value,
      slots: room.slots,
      host_name: caller.name,
    });

    return {
      ...created,
      mode: room.mode as RoomMode,
      target_value: room.target_value,
      slots: room.slots,
      rematch_of: room.id,
    };
  }

  async removeSilentLobbyMember(
    roomId: string,
    memberId: string,
    now = new Date(),
  ): Promise<boolean> {
    const cfg = await this.roomConfigService.getSettings();
    const out = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (!room || room.status !== 'lobby') {
        return null;
      }
      const activeMembers = await tx.member.findMany({
        where: { room_id: room.id, left_at: null, removed: false },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });
      const target = activeMembers.find((m) => m.id === memberId);
      if (!target) {
        return null;
      }

      await tx.member.update({
        where: { id: target.id },
        data: { left_at: now, connected: false, disconnected_at: target.disconnected_at ?? now },
      });

      const remaining = activeMembers.filter((m) => m.id !== target.id);
      let nextHostId = room.host_member_id;
      let nextStatus: RoomStatus = 'lobby';
      let closedAt: Date | null = null;
      let closedReason: string | null = null;
      let finishedAt: Date | null = null;
      let hostTransferred = false;
      let newHostName: string | null = null;

      if (remaining.length === 0) {
        nextHostId = null;
        nextStatus = 'cancelled';
        closedAt = now;
        finishedAt = now;
        closedReason = 'empty';
      } else if (room.host_member_id === target.id) {
        nextHostId = selectNextHost(
          remaining.map((m) => ({
            id: m.id,
            subjectId: m.subject_id,
            subjectType: m.subject_type as SubjectType,
            joinedAt: m.joined_at,
            leftAt: m.left_at,
            removed: m.removed,
          })),
          target.id,
        );
        if (nextHostId) {
          hostTransferred = true;
          newHostName = remaining.find((m) => m.id === nextHostId)?.name ?? null;
        } else {
          nextStatus = 'cancelled';
          closedAt = now;
          finishedAt = now;
          closedReason = 'empty';
        }
      }

      const updatedRoom = await tx.room.update({
        where: { id: room.id },
        data: {
          host_member_id: nextHostId,
          status: nextStatus,
          closed_at: closedAt,
          finished_at: finishedAt,
          closed_reason: closedReason,
          last_activity_at: now,
        },
      });

      let eventVersion = await this.recordRoomEventInTx(tx, room.id, 'runner_left', now, {
        room_id: room.id,
        runner_id: target.id,
        reason: 'presence_timeout',
      });
      if (hostTransferred && nextHostId) {
        eventVersion = await this.recordRoomEventInTx(tx, room.id, 'host_changed', now, {
          room_id: room.id,
          new_host_runner_id: nextHostId,
          new_host_name: newHostName ?? 'Host',
        });
      }
      if (nextStatus === 'cancelled') {
        eventVersion = await this.recordRoomEventInTx(tx, room.id, 'room.closed', now, {
          room_id: room.id,
          reason: closedReason ?? 'empty',
        });
      }

      return {
        room: { ...updatedRoom, event_version: eventVersion },
        remaining,
        targetId: target.id,
        hostTransferred,
        newHostName,
        eventVersion,
      };
    });

    if (!out) return false;

    const snapshot = await this.syncRedisState(out.room, out.remaining);
    await this.redis.setMemberPresence(out.room.id, out.targetId, {
      state: 'left',
      connected: false,
      last_seen_ms: now.getTime(),
    });
    await this.redis.publishRoomFanout({
      roomId: out.room.id,
      channel: 'control',
      closeMemberIds: [out.targetId],
      closeCode: WS_CLOSE_FORBIDDEN,
      closeReason: 'Removed from lobby due to disconnect timeout.',
    });

    if (out.room.status === 'cancelled') {
      await this.redis.publishRoomFanout({
        roomId: out.room.id,
        channel: 'main',
        payload: {
          type: 'room.closed',
          room_id: out.room.id,
          version: out.eventVersion,
          reason: out.room.closed_reason ?? 'empty',
          server_now_ms: now.getTime(),
        },
      });
      await this.redis.expireRoomKeysAfterFinish(
        out.room.id,
        out.remaining.map((m) => m.id),
      );
    } else {
      await this.redis.publishRoomFanout({
        roomId: out.room.id,
        channel: 'main',
        payload: {
          type: 'runner_left',
          room_id: out.room.id,
          version: out.hostTransferred ? out.eventVersion - 1 : out.eventVersion,
          runner_id: out.targetId,
          reason: 'presence_timeout',
          server_now_ms: now.getTime(),
        },
      });
      if (out.hostTransferred && out.room.host_member_id) {
        await this.redis.publishRoomFanout({
          roomId: out.room.id,
          channel: 'main',
          payload: {
            type: 'host_changed',
            room_id: out.room.id,
            version: out.eventVersion,
            new_host_runner_id: out.room.host_member_id,
            new_host_name: out.newHostName ?? 'Host',
            server_now_ms: now.getTime(),
          },
        });
      }
      await this.publishLobbySnapshot(snapshot, cfg, now);
    }

    return true;
  }

  async closeIdleLobbies(now = new Date(), batchSize = 100): Promise<number> {
    const cfg = await this.roomConfigService.getSettings();
    const cutoff = new Date(now.getTime() - cfg.lobby_idle_timeout_s * 1000);
    const staleRooms = await this.prisma.room.findMany({
      where: {
        status: 'lobby',
        last_activity_at: { lt: cutoff },
      },
      take: Math.max(1, batchSize),
      orderBy: [{ last_activity_at: 'asc' }],
    });

    let closed = 0;
    for (const stale of staleRooms) {
      const done = await this.txHelper.runInTransaction(async (tx) => {
        const room = await this.lockRoomById(tx, stale.id);
        if (!room || room.status !== 'lobby' || room.last_activity_at >= cutoff) {
          return null;
        }
        const activeMembers = await tx.member.findMany({
          where: { room_id: room.id, left_at: null, removed: false },
        });
        const updatedRoom = await tx.room.update({
          where: { id: room.id },
          data: {
            status: 'cancelled',
            closed_at: now,
            finished_at: now,
            closed_reason: 'idle_timeout',
            last_activity_at: now,
          },
        });
        const eventVersion = await this.recordRoomEventInTx(tx, room.id, 'room.closed', now, {
          room_id: room.id,
          reason: 'idle_timeout',
        });
        return {
          room: { ...updatedRoom, event_version: eventVersion },
          activeMembers,
          eventVersion,
        };
      });

      if (!done) continue;
      closed += 1;
      await this.syncRedisState(done.room, done.activeMembers);
      await this.redis.publishRoomFanout({
        roomId: done.room.id,
        channel: 'main',
        payload: {
          type: 'room.closed',
          room_id: done.room.id,
          version: done.eventVersion,
          reason: 'idle_timeout',
          server_now_ms: now.getTime(),
        },
      });
      await this.redis.expireRoomKeysAfterFinish(
        done.room.id,
        done.activeMembers.map((m) => m.id),
      );
      if (done.activeMembers.length > 0) {
        await this.redis.publishRoomFanout({
          roomId: done.room.id,
          channel: 'control',
          closeMemberIds: done.activeMembers.map((m) => m.id),
          closeCode: WS_CLOSE_FORBIDDEN,
          closeReason: 'Lobby closed due to inactivity.',
        });
      }
    }
    return closed;
  }

  async tryFinalizeRoom(roomId: string, traceId = ''): Promise<boolean> {
    const cfg = await this.roomConfigService.getSettings();
    const finalized = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (
        !room ||
        room.status === 'finished' ||
        room.status === 'cancelled' ||
        room.status === 'lobby'
      ) {
        return null;
      }

      const now = new Date();
      const allMembers = await tx.member.findMany({
        where: { room_id: room.id, removed: false },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });
      const existingResults = await tx.result.findMany({ where: { room_id: room.id } });
      const finishedSet = new Set(existingResults.map((r) => r.member_id));

      const ready = shouldRoomFinish({
        mode: room.mode as RoomMode,
        goAt: room.go_at,
        targetValue: room.target_value,
        raceTimeoutS: cfg.race_timeout_s,
        finishGraceUntil: room.finish_grace_until ?? null,
        now,
        members: allMembers.map((m) => ({
          leftAt: m.left_at,
          removed: m.removed,
          finished: finishedSet.has(m.id),
          connected: m.connected,
        })),
      });

      if (!ready) {
        return null;
      }

      return this.finalizeRoomInTx(tx, room, allMembers, now, traceId, cfg.race_timeout_s);
    });

    if (!finalized) {
      return false;
    }

    await this.afterFinalize(finalized);
    return true;
  }

  @Interval(5_000)
  async promoteElapsedCountdowns(): Promise<number> {
    if (process.env['SKIP_DB_CONNECT'] === 'true') {
      return 0;
    }
    const now = new Date();
    const dueRooms = await this.prisma.room.findMany({
      where: {
        status: 'countdown',
        go_at: { lte: now },
      },
      take: 100,
    });

    let promoted = 0;
    for (const room of dueRooms) {
      const didPromote = await this.promoteSingleRoom(room.id, now);
      if (didPromote) promoted += 1;
    }

    await this.finalizeElapsedTimedRooms(now);
    return promoted;
  }

  async syncDisconnectFinishGrace(roomId: string, traceId = ''): Promise<boolean> {
    const cfg = await this.roomConfigService.getSettings();
    const res = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (
        !room ||
        room.status === 'finished' ||
        room.status === 'cancelled' ||
        room.status === 'lobby'
      ) {
        return { finalized: null as FinalizedRoomPayload | null, graceUntil: null as Date | null };
      }

      const now = new Date();
      const allMembers = await tx.member.findMany({
        where: { room_id: room.id, removed: false },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });
      const existingResults = await tx.result.findMany({ where: { room_id: room.id } });
      const finishedSet = new Set(existingResults.map((r) => r.member_id));

      const shouldFinishNow = shouldRoomFinish({
        mode: room.mode as RoomMode,
        goAt: room.go_at,
        targetValue: room.target_value,
        raceTimeoutS: cfg.race_timeout_s,
        finishGraceUntil: room.finish_grace_until ?? null,
        now,
        members: allMembers.map((m) => ({
          leftAt: m.left_at,
          removed: m.removed,
          finished: finishedSet.has(m.id),
          connected: m.connected,
        })),
      });
      if (shouldFinishNow) {
        const finalized = await this.finalizeRoomInTx(
          tx,
          room,
          allMembers,
          now,
          traceId,
          cfg.race_timeout_s,
        );
        return { finalized, graceUntil: null as Date | null };
      }

      if (room.mode === 'distance') {
        const decision = evaluateDistanceFinishGrace({
          mode: 'distance',
          goAt: room.go_at,
          raceTimeoutS: cfg.race_timeout_s,
          disconnectGraceS: cfg.disconnect_finish_grace_s,
          now,
          members: allMembers.map((m) => ({
            leftAt: m.left_at,
            removed: m.removed,
            finished: finishedSet.has(m.id),
            connected: m.connected,
          })),
        });
        if (decision.action === 'finalize_now') {
          const finalized = await this.finalizeRoomInTx(
            tx,
            room,
            allMembers,
            now,
            traceId,
            cfg.race_timeout_s,
          );
          return { finalized, graceUntil: null as Date | null };
        }
        if (decision.action === 'wait_grace') {
          const nextGrace =
            room.finish_grace_until &&
            room.finish_grace_until.getTime() < decision.graceUntil.getTime()
              ? room.finish_grace_until
              : decision.graceUntil;
          if (
            !room.finish_grace_until ||
            room.finish_grace_until.getTime() !== nextGrace.getTime()
          ) {
            await tx.room.update({
              where: { id: room.id },
              data: { finish_grace_until: nextGrace },
            });
          }
          return { finalized: null as FinalizedRoomPayload | null, graceUntil: nextGrace };
        }
        if (room.finish_grace_until) {
          await tx.room.update({
            where: { id: room.id },
            data: { finish_grace_until: null },
          });
        }
      }

      return { finalized: null as FinalizedRoomPayload | null, graceUntil: null as Date | null };
    });

    if (res.finalized) {
      await this.afterFinalize(res.finalized);
      return true;
    }
    if (res.graceUntil) {
      await this.persistGraceSnapshotAndTimer(roomId, res.graceUntil);
    }
    return false;
  }

  async clearDisconnectFinishGraceIfUnfinished(roomId: string, memberId: string): Promise<void> {
    const existingResult = await this.prisma.result.findUnique({
      where: { room_id_member_id: { room_id: roomId, member_id: memberId } },
      select: { member_id: true },
    });
    if (existingResult) {
      return;
    }
    const updated = await this.prisma.room.updateMany({
      where: {
        id: roomId,
        finish_grace_until: { not: null },
        status: { in: ['countdown', 'live'] },
      },
      data: { finish_grace_until: null },
    });
    if (updated.count > 0) {
      const finTimer = this.finishTimers.get(roomId);
      if (finTimer) {
        clearTimeout(finTimer);
        this.finishTimers.delete(roomId);
      }
      const state = await this.redis.getRoomState(roomId);
      if (state) {
        await this.redis.setRoomState(
          roomId,
          { ...state, finish_grace_until: null },
          ROOM_REDIS_FINISH_TTL_S,
        );
      }
    }
  }

  private async persistGraceSnapshotAndTimer(roomId: string, graceUntil: Date): Promise<void> {
    const state = await this.redis.getRoomState(roomId);
    if (state) {
      await this.redis.setRoomState(
        roomId,
        { ...state, finish_grace_until: graceUntil.toISOString() },
        ROOM_REDIS_FINISH_TTL_S,
      );
    }
    this.scheduleTimedFinish(roomId, graceUntil);
  }

  async getInternalRaceWindow(roomId: string) {
    const room = await this.prisma.room.findUnique({ where: { id: roomId } });
    if (!room) {
      throw AppException.notFound('Room');
    }
    const cfg = await this.roomConfigService.getSettings();
    const now = new Date();
    const effectiveStatus = deriveRoomStatus(
      room.status as RoomStatus,
      room.go_at,
      now,
      room.mode as RoomMode,
      room.target_value,
      cfg.race_timeout_s,
      room.finish_grace_until,
    );
    let endAt: Date | null = null;
    if (room.go_at) {
      if (room.mode === 'timed') {
        endAt = computeTimedEndAt(room.go_at, room.target_value);
      } else if (room.finished_at) {
        endAt = room.finished_at;
      } else if (room.finish_grace_until) {
        endAt = room.finish_grace_until;
      } else if (cfg.race_timeout_s > 0) {
        endAt = new Date(room.go_at.getTime() + cfg.race_timeout_s * 1000);
      }
    }
    return {
      room_id: room.id,
      mode: room.mode as RoomMode,
      target_value: room.target_value,
      status: effectiveStatus,
      go_at: room.go_at ? room.go_at.toISOString() : null,
      end_at: endAt ? endAt.toISOString() : null,
      race_timeout_s: cfg.race_timeout_s,
    };
  }

  async finalizeElapsedTimedRooms(now = new Date()): Promise<number> {
    if (process.env['SKIP_DB_CONNECT'] === 'true') {
      return 0;
    }
    const cfg = await this.roomConfigService.getSettings();
    const raceTimeoutS = cfg.race_timeout_s;
    const dueTimedRooms = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "rooms"
      WHERE "status" IN ('countdown', 'live')
        AND "go_at" IS NOT NULL
        AND (
          ("mode" = 'timed' AND ("go_at" + ("target_value" * INTERVAL '1 second')) <= ${now})
          OR
          ("mode" = 'distance' AND ${raceTimeoutS}::int > 0 AND ("go_at" + (${raceTimeoutS}::int * INTERVAL '1 second')) <= ${now})
          OR
          ("mode" = 'distance' AND "finish_grace_until" IS NOT NULL AND "finish_grace_until" <= ${now})
        )
      LIMIT 100
    `;

    let finalizedCount = 0;
    for (const row of dueTimedRooms) {
      const done = await this.tryFinalizeRoom(row.id);
      if (done) finalizedCount += 1;
    }
    return finalizedCount;
  }

  async promoteSingleRoom(roomId: string, now = new Date()): Promise<boolean> {
    const promoted = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (!room || room.status !== 'countdown' || !room.go_at || room.go_at > now) {
        return null;
      }

      const activeMembers = await tx.member.findMany({
        where: { room_id: room.id, left_at: null, removed: false },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });

      const updated = await tx.room.update({
        where: { id: room.id },
        data: { status: 'live', last_activity_at: now },
      });
      const eventVersion = await this.recordRoomEventInTx(tx, room.id, 'room.started', now, {
        room_id: room.id,
        start_at_ms: room.go_at.getTime(),
        server_now_ms: now.getTime(),
        live_mode: room.live_mode,
      });

      return {
        room: { ...updated, event_version: eventVersion },
        activeMembers,
        eventVersion,
      };
    });

    if (!promoted) return false;

    await this.syncRedisState(promoted.room, promoted.activeMembers);
    await this.redis.publishRoomFanout({
      roomId: promoted.room.id,
      channel: 'main',
      payload: {
        type: 'room.started',
        room_id: promoted.room.id,
        version: promoted.eventVersion,
        status: 'live',
        live_positions_mode: (promoted.room.live_mode as LiveMode | null) ?? 'results_only',
        start_at_ms: promoted.room.go_at?.getTime() ?? now.getTime(),
        server_now_ms: now.getTime(),
      },
    });
    return true;
  }

  private async finalizeRoomInTx(
    tx: Prisma.TransactionClient,
    room: LockedRoomRow,
    nonRemovedMembers: Member[],
    now: Date,
    traceId: string,
    raceTimeoutS?: number,
  ): Promise<FinalizedRoomPayload> {
    const existingResults = await tx.result.findMany({ where: { room_id: room.id } });
    const resultByMember = new Map(existingResults.map((r) => [r.member_id, r]));
    const progressMap = await this.redis.getAllProgress(room.id);

    const eligibleMembers = nonRemovedMembers.filter(
      (m) => m.left_at === null || (room.go_at !== null && m.left_at >= room.go_at),
    );

    const finishInputs = eligibleMembers.map((m) => {
      const existing = resultByMember.get(m.id);
      const redisProg = progressMap[m.id];
      const distanceM = Math.max(existing?.distance_m ?? 0, redisProg?.distance_m ?? 0);
      let finishS: number | null = existing?.finish_s ?? redisProg?.finish_s ?? null;
      if (
        room.mode === 'distance' &&
        finishS === null &&
        distanceM >= room.target_value &&
        room.go_at !== null
      ) {
        finishS = computeDistanceFinishSeconds(now.getTime(), room.go_at.getTime());
      }
      if (room.mode === 'timed') {
        finishS = null;
      }
      const leftEarly = existing ? existing.left_early : m.left_at !== null;
      return {
        memberId: m.id,
        distanceM,
        finishS,
        leftEarly,
      };
    });

    const ranked = rankRaceResults(room.mode as RoomMode, finishInputs, this.config.tieWindowM);

    const timedOut =
      isTimedRaceExpired(room.mode as RoomMode, room.go_at, room.target_value, now) ||
      isDistanceRaceTimedOut(room.mode as RoomMode, room.go_at, raceTimeoutS, now) ||
      isDisconnectGraceExpired(room.mode as RoomMode, room.finish_grace_until ?? null, now);
    const closedReason: 'all_finished' | 'all_left' | 'timeout' = timedOut
      ? 'timeout'
      : ranked.length > 0 && ranked.every((r) => r.leftEarly)
        ? 'all_left'
        : 'all_finished';

    for (const r of ranked) {
      const existing = resultByMember.get(r.memberId);
      await tx.result.upsert({
        where: { room_id_member_id: { room_id: room.id, member_id: r.memberId } },
        create: {
          room_id: room.id,
          member_id: r.memberId,
          distance_m: r.distanceM,
          finish_s: r.finishS,
          rank: r.rank,
          original_rank: r.rank,
          tied: r.tied,
          activity_id: existing?.activity_id ?? null,
          activity_status: existing?.activity_status ?? null,
          left_early: r.leftEarly,
        },
        update: {
          distance_m: r.distanceM,
          finish_s: r.finishS,
          rank: r.rank,
          original_rank: existing?.original_rank ?? r.rank,
          tied: r.tied,
          left_early: r.leftEarly,
        },
      });
    }

    const updatedRoom = await tx.room.update({
      where: { id: room.id },
      data: {
        status: 'finished',
        finished_at: now,
        closed_at: now,
        closed_reason: closedReason,
        last_activity_at: now,
      },
    });

    const eventVersion = await this.recordRoomEventInTx(tx, room.id, 'finished', now, {
      room_id: room.id,
      reason: closedReason,
      finished_at: now.toISOString(),
    });

    const memberById = new Map(eligibleMembers.map((m) => [m.id, m]));
    const eventId = generateEventId();
    const envelope = {
      event_id: eventId,
      type: 'race.finished',
      version: 1,
      occurred_at: now.toISOString(),
      producer: 'room-service',
      trace_id: traceId,
      payload: {
        room_id: room.id,
        mode: room.mode as RoomMode,
        results: ranked
          .filter((r) => !r.leftEarly)
          .map((r) => {
            const member = memberById.get(r.memberId)!;
            return {
              member_id: r.memberId,
              subject_id: member.subject_id,
              subject_type: member.subject_type as SubjectType,
              rank: r.rank,
              distance_m: r.distanceM,
              finish_s: r.finishS,
              tied: r.tied,
              left_early: false,
            };
          }),
      },
    };

    const validation = this.contractValidator.validate('race.finished', envelope);
    if (!validation.valid) {
      throw new Error(`Invalid race.finished contract payload: ${validation.reason}`);
    }

    await tx.outbox.create({
      data: {
        id: eventId,
        topic: 'race.finished',
        payload: envelope as Prisma.InputJsonValue,
      },
    });

    return {
      room: { ...updatedRoom, event_version: eventVersion },
      members: eligibleMembers,
      ranked,
      finishedAt: now,
      closedReason,
    };
  }

  private async afterFinalize(finalized: FinalizedRoomPayload): Promise<void> {
    const { room, members, ranked, finishedAt, closedReason } = finalized;
    const cdTimer = this.countdownTimers.get(room.id);
    if (cdTimer) {
      clearTimeout(cdTimer);
      this.countdownTimers.delete(room.id);
    }
    const finTimer = this.finishTimers.get(room.id);
    if (finTimer) {
      clearTimeout(finTimer);
      this.finishTimers.delete(room.id);
    }

    await this.syncRedisState(
      room,
      members.filter((m) => m.left_at === null && !m.removed),
    );
    await this.redis.expireRoomKeysAfterFinish(
      room.id,
      members.map((m) => m.id),
      ROOM_REDIS_FINISH_TTL_S,
    );

    const wsVersion = await this.redis.nextWsVersion(room.id, room.event_version);
    const memberById = new Map(members.map((m) => [m.id, m]));

    await this.redis.publishRoomFanout({
      roomId: room.id,
      channel: 'main',
      payload: {
        type: 'race.ended',
        room_id: room.id,
        version: wsVersion,
        reason: closedReason,
        finished_at: finishedAt.toISOString(),
        server_now_ms: finishedAt.getTime(),
      },
    });

    await this.redis.publishRoomFanout({
      roomId: room.id,
      channel: 'main',
      payload: {
        type: 'finished',
        room_id: room.id,
        version: wsVersion,
        reason: closedReason,
        finished_at: finishedAt.toISOString(),
        results: ranked.map((r) => ({
          member_id: r.memberId,
          name: memberById.get(r.memberId)?.name ?? '',
          rank: r.rank,
          distance_m: r.distanceM,
          finish_s: r.finishS,
          tied: r.tied,
          left: r.leftEarly,
          award: r.rank === 1 ? 'WINNER' : null,
        })),
      },
    });
  }

  private scheduleCountdownTransition(roomId: string, goAt: Date): void {
    const existing = this.countdownTimers.get(roomId);
    if (existing) {
      clearTimeout(existing);
    }

    const delayMs = Math.max(0, goAt.getTime() - Date.now());
    const timer = setTimeout(() => {
      this.countdownTimers.delete(roomId);
      this.promoteSingleRoom(roomId, new Date()).catch((err) => {
        this.logger.warn(
          { room_id: roomId, err: err instanceof Error ? err.message : String(err) },
          'Failed to promote countdown room to live',
        );
      });
    }, delayMs);
    timer.unref();
    this.countdownTimers.set(roomId, timer);
  }

  private scheduleTimedFinish(roomId: string, endAt: Date): void {
    const existing = this.finishTimers.get(roomId);
    if (existing) {
      clearTimeout(existing);
    }

    const delayMs = Math.max(0, endAt.getTime() - Date.now());
    const timer = setTimeout(() => {
      this.finishTimers.delete(roomId);
      this.tryFinalizeRoom(roomId).catch((err) => {
        this.logger.warn(
          { room_id: roomId, err: err instanceof Error ? err.message : String(err) },
          'Failed to finalize timed room',
        );
      });
    }, delayMs);
    timer.unref();
    this.finishTimers.set(roomId, timer);
  }

  private async reconcileClockStatus(
    room: Room,
    activeMembers: Member[],
    now: Date,
    raceTimeoutS?: number,
  ): Promise<RoomStatus> {
    const effective = deriveRoomStatus(
      room.status as RoomStatus,
      room.go_at,
      now,
      room.mode as RoomMode,
      room.target_value,
      raceTimeoutS,
      room.finish_grace_until,
    );
    if (effective === 'finished' && room.status !== 'finished') {
      await this.tryFinalizeRoom(room.id);
      return 'finished';
    }
    if (room.status === 'countdown' && effective === 'live') {
      await this.promoteSingleRoom(room.id, now);
    }
    return effective;
  }

  private canMemberReadRoom(
    room: Room,
    members: Member[],
    subjectId: string,
    effectiveStatus: RoomStatus,
  ): boolean {
    return members.some((m) => {
      if (m.subject_id !== subjectId || m.removed) {
        return false;
      }
      if (effectiveStatus === 'lobby' || effectiveStatus === 'cancelled') {
        return m.left_at === null;
      }
      return m.left_at === null || (room.go_at !== null && m.left_at >= room.go_at);
    });
  }

  private async lockRoomByCode(
    tx: Prisma.TransactionClient,
    code: string,
  ): Promise<LockedRoomRow | null> {
    const rows = await tx.$queryRaw<LockedRoomRow[]>`
      SELECT "id", "code", "host_member_id", "mode", "target_value", "title", "slots",
             "status", "live_mode", "notice_version", "event_version", "results_version", "go_at",
             "created_by", "created_at", "last_activity_at", "finished_at", "closed_at", "closed_reason",
             "finish_grace_until"
      FROM "rooms"
      WHERE "code" = ${code}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  private async lockRoomById(
    tx: Prisma.TransactionClient,
    roomId: string,
  ): Promise<LockedRoomRow | null> {
    const rows = await tx.$queryRaw<LockedRoomRow[]>`
      SELECT "id", "code", "host_member_id", "mode", "target_value", "title", "slots",
             "status", "live_mode", "notice_version", "event_version", "results_version", "go_at",
             "created_by", "created_at", "last_activity_at", "finished_at", "closed_at", "closed_reason",
             "finish_grace_until"
      FROM "rooms"
      WHERE "id" = ${roomId}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  private async recordRoomEventInTx(
    tx: Prisma.TransactionClient,
    roomId: string,
    type: string,
    now: Date,
    payload: Record<string, unknown>,
  ): Promise<number> {
    const updated = await tx.room.update({
      where: { id: roomId },
      data: {
        event_version: { increment: 1 },
        last_activity_at: now,
      },
      select: { event_version: true },
    });
    const version = updated.event_version;
    if (tx.roomEvent) {
      await tx.roomEvent.create({
        data: {
          id: generateRoomEventId(),
          room_id: roomId,
          version,
          type,
          payload: { ...payload, version } as Prisma.InputJsonValue,
          created_at: now,
        },
      });
    }
    return version;
  }

  private buildRoomStatePayload(
    room: LockedRoomRow | Room,
    activeMembers: Member[],
    callerSubjectId: string,
    cfg: RoomSettingsConfig,
    now: Date,
    options?: { guestToken?: string },
  ) {
    const mode = room.mode as RoomMode;
    const status = room.status as RoomStatus;
    const uiTarget = formatUiTarget(mode, room.target_value);
    const joined = activeMembers.length;
    const waitingCount = Math.max(0, room.slots - joined);
    const guestCount = activeMembers.filter((m) => m.subject_type === 'guest').length;
    const liveModeIfNow = decideLiveMode(
      activeMembers.map((m) => ({ subjectType: m.subject_type as SubjectType })),
    );
    const effectiveLiveMode = (room.live_mode as LiveMode | null) ?? liveModeIfNow;
    const modeNotice =
      effectiveLiveMode === 'live'
        ? { level: 'ok' as const, text: cfg.live_mode_text }
        : { level: 'info' as const, text: cfg.results_only_mode_text };

    const callerMember = activeMembers.find((m) => m.subject_id === callerSubjectId) ?? null;

    return {
      room_id: room.id,
      code: room.code,
      link: buildRoomLink(this.config.publicBaseUrl, room.code),
      title: room.title ?? buildRoomTitle(mode, room.target_value),
      race_type: mode,
      mode,
      target: uiTarget.target,
      unit: uiTarget.unit,
      target_value: room.target_value,
      slots: room.slots,
      joined,
      status,
      live_mode: room.live_mode as LiveMode | null,
      live_positions_mode: effectiveLiveMode,
      mode_notice: modeNotice,
      host_runner_id: room.host_member_id,
      me: callerMember
        ? {
            runner_id: callerMember.id,
            is_host: callerMember.id === room.host_member_id,
          }
        : null,
      member_id: callerMember?.id ?? null,
      name: callerMember?.name ?? null,
      color: callerMember?.color ?? null,
      is_host: callerMember ? callerMember.id === room.host_member_id : false,
      is_guest: callerMember ? callerMember.subject_type === 'guest' : false,
      runners: activeMembers.map((m) => ({
        runner_id: m.id,
        display_name: m.name,
        initial: extractInitial(m.name),
        is_host: m.id === room.host_member_id,
        is_you: m.subject_id === callerSubjectId,
        is_guest: m.subject_type === 'guest',
        live_positions: m.subject_type !== 'guest',
        color_key: colorKeyForColor(m.color),
        color: m.color,
        connected: m.connected,
        joined_at: m.joined_at.toISOString(),
      })),
      members: activeMembers.map((m) => ({
        id: m.id,
        name: m.name,
        color: m.color,
        is_host: m.id === room.host_member_id,
        is_guest: m.subject_type === 'guest',
      })),
      waiting_slots: Array.from({ length: waitingCount }, () => ({ state: 'waiting' as const })),
      can_start: canStartRoom(joined, room.slots, status, {
        minSlots: cfg.slots.min,
        maxSlots: cfg.slots.max,
        requireFullToStart: cfg.require_full_to_start,
      }),
      live_mode_if_started_now: liveModeIfNow,
      guest_count: guestCount,
      go_at: room.go_at ? room.go_at.toISOString() : null,
      server_time: now.toISOString(),
      server_now_ms: now.getTime(),
      version: room.event_version,
      ...(options?.guestToken ? { guest_token: options.guestToken } : {}),
    };
  }

  private async syncRedisState(
    room: LockedRoomRow | Room,
    activeMembers: Member[],
  ): Promise<RedisRoomStateSnapshot> {
    const snapshot: RedisRoomStateSnapshot = {
      id: room.id,
      code: room.code,
      host_member_id: room.host_member_id,
      mode: room.mode as RoomMode,
      target_value: room.target_value,
      title: room.title ?? buildRoomTitle(room.mode as RoomMode, room.target_value),
      slots: room.slots,
      status: room.status as RoomStatus,
      live_mode: room.live_mode as LiveMode | null,
      event_version: room.event_version,
      go_at: room.go_at ? room.go_at.toISOString() : null,
      finished_at: room.finished_at ? room.finished_at.toISOString() : null,
      finish_grace_until: room.finish_grace_until ? room.finish_grace_until.toISOString() : null,
      members: activeMembers.map((m) => ({
        id: m.id,
        subject_id: m.subject_id,
        subject_type: m.subject_type as SubjectType,
        name: m.name,
        color: m.color,
        premium: m.premium,
        is_host: m.id === room.host_member_id,
        connected: m.connected,
        joined_at: m.joined_at.toISOString(),
        left_at: m.left_at ? m.left_at.toISOString() : null,
      })),
    };
    await this.redis.setRoomState(room.id, snapshot, ROOM_REDIS_FINISH_TTL_S);
    return snapshot;
  }

  private async publishLobbySnapshot(
    snapshot: RedisRoomStateSnapshot,
    cfg: RoomSettingsConfig,
    now = new Date(),
  ): Promise<void> {
    const active = snapshot.members.filter((m) => m.left_at === null);
    const joined = active.length;
    const uiTarget = formatUiTarget(snapshot.mode, snapshot.target_value);
    const liveModeNow = decideLiveMode(active.map((m) => ({ subjectType: m.subject_type })));
    const modeNotice =
      liveModeNow === 'live'
        ? { level: 'ok' as const, text: cfg.live_mode_text }
        : { level: 'info' as const, text: cfg.results_only_mode_text };

    await this.redis.publishRoomFanout({
      roomId: snapshot.id,
      channel: 'main',
      payload: {
        type: 'lobby',
        room_id: snapshot.id,
        code: snapshot.code,
        title: snapshot.title ?? buildRoomTitle(snapshot.mode, snapshot.target_value),
        race_type: snapshot.mode,
        target: uiTarget.target,
        unit: uiTarget.unit,
        status: snapshot.status,
        slots: snapshot.slots,
        joined,
        can_start: canStartRoom(joined, snapshot.slots, snapshot.status, {
          minSlots: cfg.slots.min,
          maxSlots: cfg.slots.max,
          requireFullToStart: cfg.require_full_to_start,
        }),
        guest_count: active.filter((m) => m.subject_type === 'guest').length,
        live_mode_if_started_now: liveModeNow,
        live_positions_mode: liveModeNow,
        mode_notice: modeNotice,
        host_runner_id: snapshot.host_member_id,
        version: snapshot.event_version ?? 1,
        server_now_ms: now.getTime(),
        runners: active.map((m) => ({
          runner_id: m.id,
          display_name: m.name,
          initial: extractInitial(m.name),
          is_host: m.is_host,
          is_guest: m.subject_type === 'guest',
          live_positions: m.subject_type !== 'guest',
          color_key: colorKeyForColor(m.color),
          color: m.color,
          connected: m.connected ?? true,
          joined_at: m.joined_at ?? now.toISOString(),
        })),
        members: active.map((m) => ({
          id: m.id,
          name: m.name,
          color: m.color,
          is_host: m.is_host,
          is_guest: m.subject_type === 'guest',
        })),
        waiting_slots: Array.from({ length: Math.max(0, snapshot.slots - joined) }, () => ({
          state: 'waiting',
        })),
      },
    });
  }

  private async resolveMyCanAppeal(params: {
    subjectType: string;
    myRow: {
      activity_id: string | null;
      activity_status: string | null;
      left_early: boolean;
    } | null;
    verificationState: string | null;
  }): Promise<boolean> {
    const { myRow } = params;
    if (
      params.subjectType !== 'user' ||
      !myRow ||
      myRow.left_early ||
      !myRow.activity_id ||
      myRow.activity_status === 'deleted'
    ) {
      return false;
    }

    const stateAppealable =
      params.verificationState === 'under_review' ||
      params.verificationState === 'disqualified' ||
      myRow.activity_status === 'needs_review' ||
      myRow.activity_status === 'rejected';
    if (!stateAppealable) {
      return false;
    }

    if (
      this.verificationClient &&
      typeof this.verificationClient.fetchActivityVerdict === 'function'
    ) {
      const verdictRes = await this.verificationClient.fetchActivityVerdict(myRow.activity_id);
      if (verdictRes.kind === 'found') {
        return verdictRes.verdict.can_appeal;
      }
      if (verdictRes.kind === 'not_found') {
        return false;
      }
    }

    return true;
  }
}
