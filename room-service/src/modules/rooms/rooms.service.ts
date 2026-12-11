import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Member, Prisma, Room } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { RequestSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { JwtVerifierService } from '../../common/guards/jwt-verifier.service';
import {
  generateEventId,
  generateGuestDeviceId,
  generateMemberId,
  generateRoomId,
} from '../../common/ids/generate-id';
import {
  COUNTDOWN_MS,
  LiveMode,
  ROOM_PALETTE,
  RankedResult,
  RoomMode,
  RoomStatus,
  SubjectType,
  WS_CLOSE_FORBIDDEN,
  buildRoomLink,
  canStartRoom,
  computeDistanceFinishSeconds,
  computeGoAt,
  computeTimedEndAt,
  decideLiveMode,
  deriveRoomStatus,
  generateRoomCode,
  isNameTaken,
  isValidRoomCode,
  normalizeRoomCode,
  pickNextColor,
  rankRaceResults,
  selectNextHost,
  shouldRoomFinish,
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
import { CreateRoomDto, FinishRoomDto, JoinRoomDto, UpdateRoomDto } from './dto/room.dto';
import { IdentityClientService } from './identity-client.service';

interface LockedRoomRow {
  id: string;
  code: string;
  host_member_id: string | null;
  mode: string;
  target_value: number;
  slots: number;
  status: string;
  live_mode: string | null;
  go_at: Date | null;
  created_by: string;
  created_at: Date;
  finished_at: Date | null;
}

interface FinalizedRoomPayload {
  room: LockedRoomRow;
  members: Member[];
  ranked: RankedResult[];
  finishedAt: Date;
}

const MAX_CODE_RETRIES = 5;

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
    private readonly jwtVerifier: JwtVerifierService,
    private readonly identityClient: IdentityClientService,
    private readonly contractValidator: ContractValidatorService,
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

  async createRoom(subject: RequestSubject, dto: CreateRoomDto) {
    const rawHostName = dto.host_name ?? dto.name ?? 'Host';
    const nameCheck = validateMemberName(rawHostName);
    if (!nameCheck.valid) {
      throw AppException.validationFailed(nameCheck.reason, [
        { field: 'host_name', rule: 'LENGTH', message: nameCheck.reason },
      ]);
    }

    for (let attempt = 0; attempt < MAX_CODE_RETRIES; attempt++) {
      const roomId = generateRoomId();
      const memberId = generateMemberId();
      const code = generateRoomCode();

      try {
        const created = await this.txHelper.runInTransaction(async (tx) => {
          const room = await tx.room.create({
            data: {
              id: roomId,
              code,
              host_member_id: memberId,
              mode: dto.mode,
              target_value: dto.target_value,
              slots: dto.slots,
              status: 'lobby',
              live_mode: null,
              go_at: null,
              created_by: subject.sub,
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
            },
          });

          return { room, members: [hostMember] };
        });

        await this.syncRedisState(created.room, created.members);

        return {
          room_id: created.room.id,
          code: created.room.code,
          link: buildRoomLink(this.config.publicBaseUrl, created.room.code),
          status: created.room.status as RoomStatus,
          member_id: memberId,
        };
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
    const code = normalizeRoomCode(rawCode);
    if (!isValidRoomCode(code)) {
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

    return {
      mode: room.mode as RoomMode,
      target_value: room.target_value,
      slots: room.slots,
      joined: room.members.length,
      host_name: hostMember?.name ?? null,
      status: effectiveStatus,
      notice: {
        version: this.config.roomNoticeVersion,
        lines: this.config.roomNoticeLines,
      },
    };
  }

  async joinRoom(rawCode: string, rawAuthHeader: string | string[] | undefined, dto: JoinRoomDto) {
    if (dto.accepted_notice_version !== this.config.roomNoticeVersion) {
      throw AppException.noticeNotAccepted(this.config.roomNoticeVersion);
    }

    const nameCheck = validateMemberName(dto.name);
    if (!nameCheck.valid) {
      throw AppException.validationFailed(nameCheck.reason, [
        { field: 'name', rule: 'LENGTH', message: nameCheck.reason },
      ]);
    }

    const code = normalizeRoomCode(rawCode);
    if (!isValidRoomCode(code)) {
      throw AppException.notFound('Room');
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
        const room = await this.lockRoomByCode(tx, code);
        if (!room) {
          throw AppException.notFound('Room');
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
          },
        });

        return {
          room,
          member,
          activeMembers: [...activeMembers, member],
        };
      });

      const snapshot = await this.syncRedisState(result.room, result.activeMembers);
      await this.publishLobbySnapshot(snapshot);
      if (result.member.subject_type === 'guest') {
        await this.redis.publishRoomFanout({
          roomId: result.room.id,
          channel: 'control',
          closeCode: WS_CLOSE_FORBIDDEN,
          closeReason: 'Guest joined; paths channel unavailable for results_only rooms.',
        });
      }

      const joined = result.activeMembers.length;
      return {
        room_id: result.room.id,
        code: result.room.code,
        member_id: result.member.id,
        name: result.member.name,
        color: result.member.color,
        is_host: result.member.id === result.room.host_member_id,
        is_guest: result.member.subject_type === 'guest',
        joined,
        slots: result.room.slots,
        can_start: canStartRoom(joined, result.room.slots, result.room.status as RoomStatus),
        status: result.room.status as RoomStatus,
        ...(guestToken ? { guest_token: guestToken } : {}),
      };
    } catch (err) {
      if (isPrismaUniqueError(err, 'name')) {
        throw AppException.nameTaken();
      }
      throw err;
    }
  }

  async getRoom(roomId: string, subject: RequestSubject) {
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

    const joined = activeMembers.length;
    const waitingCount = Math.max(0, room.slots - joined);
    const guestCount = activeMembers.filter((m) => m.subject_type === 'guest').length;

    return {
      room_id: room.id,
      code: room.code,
      link: buildRoomLink(this.config.publicBaseUrl, room.code),
      mode: room.mode as RoomMode,
      target_value: room.target_value,
      status: effectiveStatus,
      live_mode: room.live_mode as LiveMode | null,
      go_at: room.go_at ? room.go_at.toISOString() : null,
      server_time: now.toISOString(),
      members: activeMembers.map((m) => ({
        id: m.id,
        name: m.name,
        color: m.color,
        is_host: m.id === room.host_member_id,
        is_guest: m.subject_type === 'guest',
      })),
      waiting_slots: Array.from({ length: waitingCount }, () => ({ state: 'waiting' as const })),
      joined,
      slots: room.slots,
      can_start: canStartRoom(joined, room.slots, effectiveStatus),
      live_mode_if_started_now: decideLiveMode(
        activeMembers.map((m) => ({ subjectType: m.subject_type as SubjectType })),
      ),
      guest_count: guestCount,
    };
  }

  async updateRoom(roomId: string, subject: RequestSubject, dto: UpdateRoomDto) {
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
        throw AppException.forbidden('Only the host can update room settings.');
      }

      const effectiveStatus = deriveRoomStatus(
        room.status as RoomStatus,
        room.go_at,
        new Date(),
        room.mode as RoomMode,
        room.target_value,
      );
      if (effectiveStatus !== 'lobby') {
        throw AppException.roomLocked('Room settings cannot be changed after start.');
      }

      const slotCheck = validateSlotUpdate(dto.slots, activeMembers.length);
      if (!slotCheck.valid) {
        if (slotCheck.code === 'SLOTS_BELOW_JOINED') {
          throw AppException.slotsBelowJoined(activeMembers.length);
        }
        throw AppException.validationFailed(slotCheck.reason);
      }

      const updatedRoom = await tx.room.update({
        where: { id: room.id },
        data: { slots: dto.slots },
      });

      return { room: updatedRoom, activeMembers };
    });

    const snapshot = await this.syncRedisState(result.room, result.activeMembers);
    await this.publishLobbySnapshot(snapshot);

    const joined = result.activeMembers.length;
    return {
      room_id: result.room.id,
      slots: result.room.slots,
      joined,
      can_start: canStartRoom(joined, result.room.slots, result.room.status as RoomStatus),
      status: result.room.status as RoomStatus,
    };
  }

  async removeMember(roomId: string, targetMemberId: string, subject: RequestSubject) {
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
        throw AppException.forbidden('Only the host can remove members.');
      }

      const effectiveStatus = deriveRoomStatus(
        room.status as RoomStatus,
        room.go_at,
        new Date(),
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
        data: { removed: true, left_at: new Date() },
      });

      const remaining = activeMembers.filter((m) => m.id !== target.id);
      return { room, remaining };
    });

    const snapshot = await this.syncRedisState(result.room, result.remaining);
    await this.redis.publishRoomFanout({
      roomId: result.room.id,
      channel: 'control',
      closeMemberIds: [targetMemberId],
      closeCode: WS_CLOSE_FORBIDDEN,
      closeReason: 'Removed from room by host.',
    });
    await this.publishLobbySnapshot(snapshot);

    const joined = result.remaining.length;
    return {
      room_id: result.room.id,
      removed_member_id: targetMemberId,
      joined,
      slots: result.room.slots,
      can_start: canStartRoom(joined, result.room.slots, result.room.status as RoomStatus),
    };
  }

  async leaveRoom(roomId: string, subject: RequestSubject) {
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

      const now = new Date();
      const effectiveStatus = deriveRoomStatus(
        room.status as RoomStatus,
        room.go_at,
        now,
        room.mode as RoomMode,
        room.target_value,
      );

      await tx.member.update({
        where: { id: caller.id },
        data: { left_at: now },
      });

      const remaining = activeMembers.filter((m) => m.id !== caller.id);
      let nextHostId = room.host_member_id;
      let nextStatus: RoomStatus = effectiveStatus;
      let finishedAt = room.finished_at;

      if (room.host_member_id === caller.id) {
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

        if (!nextHostId && effectiveStatus === 'lobby') {
          nextStatus = 'cancelled';
          finishedAt = now;
        }
      }

      const updatedRoom = await tx.room.update({
        where: { id: room.id },
        data: {
          host_member_id: nextHostId,
          status: nextStatus === 'finished' ? room.status : nextStatus,
          finished_at: finishedAt,
        },
      });

      return { room: updatedRoom, remaining, leftMemberId: caller.id, effectiveStatus };
    });

    const snapshot = await this.syncRedisState(result.room, result.remaining);
    if (result.room.status === 'cancelled') {
      await this.redis.expireRoomKeysAfterFinish(
        result.room.id,
        result.remaining.map((m) => m.id),
      );
      await this.redis.publishRoomFanout({
        roomId: result.room.id,
        channel: 'control',
        closeMemberIds: [result.leftMemberId, ...result.remaining.map((m) => m.id)],
        closeCode: WS_CLOSE_FORBIDDEN,
        closeReason: 'Room cancelled.',
      });
    } else if (result.room.status === 'lobby') {
      await this.redis.publishRoomFanout({
        roomId: result.room.id,
        channel: 'control',
        closeMemberIds: [result.leftMemberId],
        closeCode: WS_CLOSE_FORBIDDEN,
        closeReason: 'Left room.',
      });
      await this.publishLobbySnapshot(snapshot);
    } else {
      const progress = await this.redis.getMemberProgress(result.room.id, result.leftMemberId);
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
          distance_m: progress?.distance_m ?? 0,
          server_time: new Date().toISOString(),
        },
      });
      await this.tryFinalizeRoom(result.room.id);
    }

    const latestRoom = await this.prisma.room.findUnique({ where: { id: result.room.id } });
    return {
      room_id: result.room.id,
      left_member_id: result.leftMemberId,
      host_member_id: latestRoom?.host_member_id ?? result.room.host_member_id,
      status: (latestRoom?.status ?? result.room.status) as RoomStatus,
    };
  }

  async startRoom(roomId: string, subject: RequestSubject) {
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
        throw AppException.forbidden('Only the host can start the race.');
      }

      const now = new Date();
      const effectiveStatus = deriveRoomStatus(room.status as RoomStatus, room.go_at, now);
      if (effectiveStatus !== 'lobby') {
        throw AppException.roomLocked('Room has already started or ended.');
      }

      if (!canStartRoom(activeMembers.length, room.slots, 'lobby')) {
        throw AppException.roomNotFull();
      }

      const goAt = computeGoAt(now, COUNTDOWN_MS);
      const liveMode = decideLiveMode(
        activeMembers.map((m) => ({ subjectType: m.subject_type as SubjectType })),
      );

      const updatedRoom = await tx.room.update({
        where: { id: room.id },
        data: {
          status: 'countdown',
          go_at: goAt,
          live_mode: liveMode,
        },
      });

      return { room: updatedRoom, activeMembers, serverTime: now, goAt, liveMode };
    });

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
    await this.redis.publishRoomFanout({
      roomId: result.room.id,
      channel: 'main',
      payload: {
        type: 'countdown',
        room_id: result.room.id,
        go_at: result.goAt.toISOString(),
        server_time: result.serverTime.toISOString(),
        live_mode: result.liveMode,
      },
    });
    this.scheduleCountdownTransition(result.room.id, result.goAt);
    if (result.room.mode === 'timed') {
      this.scheduleTimedFinish(
        result.room.id,
        computeTimedEndAt(result.goAt, result.room.target_value),
      );
    }

    return {
      room_id: result.room.id,
      status: 'countdown' as const,
      live_mode: result.liveMode,
      go_at: result.goAt.toISOString(),
      server_time: result.serverTime.toISOString(),
    };
  }

  async finishMember(roomId: string, subject: RequestSubject, dto: FinishRoomDto, traceId = '') {
    const out = await this.txHelper.runInTransaction(async (tx) => {
      const room = await this.lockRoomById(tx, roomId);
      if (!room) {
        throw AppException.notFound('Room');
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
        if (existingResult && !existingResult.activity_id) {
          await tx.result.update({
            where: { room_id_member_id: { room_id: room.id, member_id: caller.id } },
            data: { activity_id: dto.activity_id },
          });
        }
        return {
          roomId: room.id,
          memberId: caller.id,
          distanceM: existingResult?.distance_m ?? redisProg?.distance_m ?? dto.distance_m,
          finishS: existingResult?.finish_s ?? redisProg?.finish_s ?? null,
          roomStatus: 'finished' as RoomStatus,
          finalized: null as FinalizedRoomPayload | null,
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
          // Server-observed time from go_at when reported distance first reaches target; ignore dto.duration_s
          finishS = computeDistanceFinishSeconds(now.getTime(), room.go_at.getTime());
        }
      }

      await tx.result.upsert({
        where: { room_id_member_id: { room_id: room.id, member_id: caller.id } },
        create: {
          room_id: room.id,
          member_id: caller.id,
          distance_m: distanceM,
          finish_s: finishS,
          activity_id: dto.activity_id,
          left_early: false,
        },
        update: {
          distance_m: distanceM,
          finish_s: finishS,
          activity_id: dto.activity_id,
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
        now,
        members: nonRemoved.map((m) => ({
          leftAt: m.left_at,
          removed: m.removed,
          finished: finishedSet.has(m.id),
        })),
      });

      let finalized: FinalizedRoomPayload | null = null;
      if (shouldFinish) {
        finalized = await this.finalizeRoomInTx(tx, room, nonRemoved, now, traceId);
      }

      return {
        roomId: room.id,
        memberId: caller.id,
        distanceM,
        finishS,
        roomStatus: (finalized ? 'finished' : effectiveStatus) as RoomStatus,
        finalized,
      };
    });

    if (out.finalized) {
      await this.afterFinalize(out.finalized);
    }

    return {
      room_id: out.roomId,
      member_id: out.memberId,
      distance_m: out.distanceM,
      finish_s: out.finishS,
      room_status: out.roomStatus,
    };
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

    const now = new Date();
    const activeMembers = room.members.filter((m) => m.left_at === null && !m.removed);
    const effectiveStatus = await this.reconcileClockStatus(room, activeMembers, now);

    if (!this.canMemberReadRoom(room, room.members, subject.sub, effectiveStatus)) {
      throw AppException.notFound('Room');
    }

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

    return {
      room_id: room.id,
      mode: room.mode as RoomMode,
      target_value: room.target_value,
      status: 'finished' as const,
      finished_at: room.finished_at ? room.finished_at.toISOString() : null,
      results: rows.map((r) => ({
        member_id: r.member_id,
        rank: r.rank ?? 1,
        name: r.member.name,
        finish_s: r.finish_s,
        distance_m: r.distance_m,
        tied: r.tied,
        left: r.left_early,
        award: r.rank === 1 ? 'WINNER' : null,
      })),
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

    const now = new Date();
    const activeMembers = room.members.filter((m) => m.left_at === null && !m.removed);
    const effectiveStatus = await this.reconcileClockStatus(room, activeMembers, now);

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

    return {
      room_id: room.id,
      mode: room.mode as RoomMode,
      status: 'finished' as const,
      target_value: room.target_value,
      finished_at: room.finished_at ? room.finished_at.toISOString() : null,
      results: rows.map((r) => ({
        member_id: r.member_id,
        subject_id: r.member.subject_id,
        subject_type: r.member.subject_type as SubjectType,
        name: r.member.name,
        rank: r.rank ?? 1,
        distance_m: r.distance_m,
        finish_s: r.finish_s,
        tied: r.tied,
        left_early: r.left_early,
      })),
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
      throw AppException.forbidden('Only the host can start a rematch.');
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

  async tryFinalizeRoom(roomId: string, traceId = ''): Promise<boolean> {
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
        now,
        members: allMembers.map((m) => ({
          leftAt: m.left_at,
          removed: m.removed,
          finished: finishedSet.has(m.id),
        })),
      });

      if (!ready) {
        return null;
      }

      return this.finalizeRoomInTx(tx, room, allMembers, now, traceId);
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
      include: {
        members: {
          where: { left_at: null, removed: false },
          orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
        },
      },
      take: 100,
    });

    let promoted = 0;
    for (const room of dueRooms) {
      const updated = await this.prisma.room.updateMany({
        where: { id: room.id, status: 'countdown' },
        data: { status: 'live' },
      });
      if (updated.count > 0) {
        promoted += 1;
        await this.syncRedisState({ ...room, status: 'live' }, room.members);
      }
    }

    await this.finalizeElapsedTimedRooms(now);
    return promoted;
  }

  async finalizeElapsedTimedRooms(now = new Date()): Promise<number> {
    if (process.env['SKIP_DB_CONNECT'] === 'true') {
      return 0;
    }
    const dueTimedRooms = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "rooms"
      WHERE "mode" = 'timed'
        AND "status" IN ('countdown', 'live')
        AND "go_at" IS NOT NULL
        AND ("go_at" + ("target_value" * INTERVAL '1 second')) <= ${now}
      LIMIT 100
    `;

    let finalizedCount = 0;
    for (const row of dueTimedRooms) {
      const done = await this.tryFinalizeRoom(row.id);
      if (done) finalizedCount += 1;
    }
    return finalizedCount;
  }

  private async finalizeRoomInTx(
    tx: Prisma.TransactionClient,
    room: LockedRoomRow,
    nonRemovedMembers: Member[],
    now: Date,
    traceId: string,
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
          tied: r.tied,
          activity_id: existing?.activity_id ?? null,
          left_early: r.leftEarly,
        },
        update: {
          distance_m: r.distanceM,
          finish_s: r.finishS,
          rank: r.rank,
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
      },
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
        results: ranked.map((r) => {
          const member = memberById.get(r.memberId)!;
          return {
            member_id: r.memberId,
            subject_id: member.subject_id,
            subject_type: member.subject_type as SubjectType,
            rank: r.rank,
            distance_m: r.distanceM,
            finish_s: r.finishS,
            tied: r.tied,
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
      room: updatedRoom,
      members: eligibleMembers,
      ranked,
      finishedAt: now,
    };
  }

  private async afterFinalize(finalized: FinalizedRoomPayload): Promise<void> {
    const { room, members, ranked, finishedAt } = finalized;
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

    const memberById = new Map(members.map((m) => [m.id, m]));
    await this.redis.publishRoomFanout({
      roomId: room.id,
      channel: 'main',
      payload: {
        type: 'finished',
        room_id: room.id,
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
      this.promoteSingleRoom(roomId).catch((err) => {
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

  private async promoteSingleRoom(roomId: string): Promise<void> {
    const now = new Date();
    const updated = await this.prisma.room.updateMany({
      where: { id: roomId, status: 'countdown', go_at: { lte: now } },
      data: { status: 'live' },
    });
    if (updated.count === 0) {
      return;
    }
    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
      include: {
        members: {
          where: { left_at: null, removed: false },
          orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
        },
      },
    });
    if (room) {
      await this.syncRedisState(room, room.members);
    }
  }

  private async reconcileClockStatus(
    room: Room,
    activeMembers: Member[],
    now: Date,
  ): Promise<RoomStatus> {
    const effective = deriveRoomStatus(
      room.status as RoomStatus,
      room.go_at,
      now,
      room.mode as RoomMode,
      room.target_value,
    );
    if (effective === 'finished' && room.status !== 'finished') {
      await this.tryFinalizeRoom(room.id);
      return 'finished';
    }
    if (room.status === 'countdown' && effective === 'live') {
      const res = await this.prisma.room.updateMany({
        where: { id: room.id, status: 'countdown' },
        data: { status: 'live' },
      });
      if (res.count > 0) {
        await this.syncRedisState({ ...room, status: 'live' }, activeMembers);
      }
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
      SELECT "id", "code", "host_member_id", "mode", "target_value", "slots",
             "status", "live_mode", "go_at", "created_by", "created_at", "finished_at"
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
      SELECT "id", "code", "host_member_id", "mode", "target_value", "slots",
             "status", "live_mode", "go_at", "created_by", "created_at", "finished_at"
      FROM "rooms"
      WHERE "id" = ${roomId}
      FOR UPDATE
    `;
    return rows[0] ?? null;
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
      slots: room.slots,
      status: room.status as RoomStatus,
      live_mode: room.live_mode as LiveMode | null,
      go_at: room.go_at ? room.go_at.toISOString() : null,
      finished_at: room.finished_at ? room.finished_at.toISOString() : null,
      members: activeMembers.map((m) => ({
        id: m.id,
        subject_id: m.subject_id,
        subject_type: m.subject_type as SubjectType,
        name: m.name,
        color: m.color,
        premium: m.premium,
        is_host: m.id === room.host_member_id,
        left_at: m.left_at ? m.left_at.toISOString() : null,
      })),
    };
    await this.redis.setRoomState(room.id, snapshot, ROOM_REDIS_FINISH_TTL_S);
    return snapshot;
  }

  private async publishLobbySnapshot(snapshot: RedisRoomStateSnapshot): Promise<void> {
    const active = snapshot.members.filter((m) => m.left_at === null);
    const joined = active.length;
    await this.redis.publishRoomFanout({
      roomId: snapshot.id,
      channel: 'main',
      payload: {
        type: 'lobby',
        room_id: snapshot.id,
        status: snapshot.status,
        slots: snapshot.slots,
        joined,
        can_start: canStartRoom(joined, snapshot.slots, snapshot.status),
        guest_count: active.filter((m) => m.subject_type === 'guest').length,
        live_mode_if_started_now: decideLiveMode(
          active.map((m) => ({ subjectType: m.subject_type })),
        ),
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
}
