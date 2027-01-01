import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import * as http from 'http';
import { WebSocket } from 'ws';
import { AppConfig } from '../../common/config/app.config';
import { RoomConfigService } from '../../common/config/room-config.service';
import { RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtVerifierService } from '../../common/guards/jwt-verifier.service';
import { MetricsService } from '../../common/metrics/metrics.service';
import {
  LiveMode,
  RoomMode,
  RoomSettingsConfig,
  RoomStatus,
  RoomWsChannel,
  SubjectType,
  WS_CLOSE_FORBIDDEN,
  WS_CLOSE_POLICY_VIOLATION,
  WS_CLOSE_TOO_LARGE,
  WS_CLOSE_UNAUTHENTICATED,
  buildEnrichedRunners,
  buildRaceMeta,
  buildRoomTitle,
  canAccessPathsChannel,
  canStartRoom,
  colorKeyForColor,
  computeDistanceFinishSeconds,
  computeProgressPct,
  computeStandings,
  decideLiveMode,
  deriveRoomStatus,
  evaluateProgressUpdate,
  evaluateWsRateLimit,
  extractInitial,
  formatUiTarget,
  isMemberSilent,
  isWsFrameOversized,
  parseRoomWsUrl,
  personalizeStandingsPayload,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ROOM_REDIS_FINISH_TTL_S,
  RedisMemberPresence,
  RedisMemberProgress,
  RedisPathPoint,
  RedisRoomMemberSnapshot,
  RedisRoomStateSnapshot,
  RedisService,
  RoomFanoutEvent,
} from '../../redis/redis.service';
import { RoomsService } from '../rooms/rooms.service';

interface ConnectedClient {
  socket: WebSocket;
  roomId: string;
  memberId: string;
  subjectId: string;
  channel: RoomWsChannel;
  premium: boolean;
  rateTimestamps: number[];
}

interface IncomingProgressFrame {
  type?: unknown;
  distance_m?: unknown;
  t?: unknown;
  lat?: unknown;
  lng?: unknown;
  points?: unknown;
}

@Injectable()
export class RoomsWsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RoomsWsService.name);
  private readonly clients = new Set<ConnectedClient>();
  private unsubscribeFanout: (() => void) | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: AppConfig,
    private readonly roomConfigService: RoomConfigService,
    private readonly jwtVerifier: JwtVerifierService,
    private readonly metrics: MetricsService,
    private readonly roomsService: RoomsService,
  ) {}

  onModuleInit(): void {
    this.unsubscribeFanout = this.redis.onRoomFanout((event) => {
      this.handleFanoutEvent(event);
    });
  }

  onModuleDestroy(): void {
    this.unsubscribeFanout?.();
    this.unsubscribeFanout = null;
    for (const client of this.clients) {
      if (client.socket.readyState === WebSocket.OPEN) {
        client.socket.close(1001, 'Server shutting down');
      }
    }
    this.clients.clear();
  }

  async handleConnection(socket: WebSocket, req: http.IncomingMessage): Promise<void> {
    // Capture frames and close events synchronously before async auth/DB checks complete.
    const pendingFrames: Array<Buffer | ArrayBuffer | Buffer[]> = [];
    let closedDuringHandshake = false;
    const onEarlyMessage = (raw: Buffer | ArrayBuffer | Buffer[]) => {
      if (pendingFrames.length < 32) {
        pendingFrames.push(raw);
      }
    };
    const onEarlyClose = () => {
      closedDuringHandshake = true;
    };
    socket.on('message', onEarlyMessage);
    socket.on('close', onEarlyClose);

    const detachEarlyListeners = () => {
      socket.off('message', onEarlyMessage);
      socket.off('close', onEarlyClose);
    };

    const parsed = parseRoomWsUrl(req.url ?? '');
    if (!parsed) {
      detachEarlyListeners();
      this.closeWithError(socket, WS_CLOSE_FORBIDDEN, 'INVALID_PATH', 'Invalid WebSocket path.');
      return;
    }

    const token = this.extractToken(parsed.token, req.headers.authorization);
    if (!token) {
      detachEarlyListeners();
      this.closeWithError(
        socket,
        WS_CLOSE_UNAUTHENTICATED,
        'UNAUTHENTICATED',
        'Missing authentication token.',
      );
      return;
    }

    let subject: RequestSubject;
    try {
      subject = await this.jwtVerifier.verifyToken(token);
    } catch {
      detachEarlyListeners();
      this.closeWithError(
        socket,
        WS_CLOSE_UNAUTHENTICATED,
        'UNAUTHENTICATED',
        'Invalid or expired token.',
      );
      return;
    }

    const room = await this.prisma.room.findUnique({
      where: { id: parsed.roomId },
      include: {
        members: {
          orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
        },
      },
    });

    if (!room) {
      detachEarlyListeners();
      this.closeWithError(socket, WS_CLOSE_FORBIDDEN, 'FORBIDDEN', 'Room not found.');
      return;
    }

    const member = room.members.find((m) => m.subject_id === subject.sub && !m.removed);
    if (!member) {
      detachEarlyListeners();
      this.closeWithError(
        socket,
        WS_CLOSE_FORBIDDEN,
        'FORBIDDEN',
        'Caller is not a member of this room.',
      );
      return;
    }

    const now = new Date();
    const earlyCfg = await this.roomConfigService.getSettings();
    const effectiveStatus = deriveRoomStatus(
      room.status as RoomStatus,
      room.go_at,
      now,
      room.mode as RoomMode,
      room.target_value,
      earlyCfg.race_timeout_s,
      room.finish_grace_until,
    );

    // Members who left in lobby before start cannot connect without rejoining
    if (
      (effectiveStatus === 'lobby' || effectiveStatus === 'cancelled') &&
      member.left_at !== null
    ) {
      detachEarlyListeners();
      this.closeWithError(
        socket,
        WS_CLOSE_FORBIDDEN,
        'FORBIDDEN',
        'Caller is no longer an active member of this room.',
      );
      return;
    }

    const activeMembers = room.members.filter((m) => m.left_at === null && !m.removed);
    const hasGuestMember = activeMembers.some((m) => m.subject_type === 'guest');

    if (parsed.channel === 'paths') {
      const gate = canAccessPathsChannel({
        subjectType: subject.sub_type,
        premium: subject.premium,
        liveMode: (room.live_mode as LiveMode | null) ?? null,
        hasGuestMember,
      });
      if (!gate.allowed) {
        detachEarlyListeners();
        this.closeWithError(socket, WS_CLOSE_FORBIDDEN, 'FORBIDDEN', gate.reason);
        return;
      }
    }

    if (effectiveStatus === 'cancelled') {
      detachEarlyListeners();
      this.closeWithError(socket, WS_CLOSE_FORBIDDEN, 'ROOM_CANCELLED', 'Room was cancelled.');
      return;
    }

    if (effectiveStatus === 'finished') {
      detachEarlyListeners();
      if (room.status !== 'finished') {
        await this.roomsService.tryFinalizeRoom(room.id);
      }
      this.sendJson(socket, {
        type: 'finished',
        room_id: room.id,
        finished_at: room.finished_at ? room.finished_at.toISOString() : now.toISOString(),
      });
      socket.close(1000, 'Room finished');
      return;
    }

    if (closedDuringHandshake || socket.readyState !== WebSocket.OPEN) {
      detachEarlyListeners();
      return;
    }

    // Reconnect before room finishes: restore active state if previously disconnected or left silently
    let reconnectedFromDisconnected = !member.connected || member.left_at !== null;
    if (
      member.left_at !== null &&
      (effectiveStatus === 'countdown' || effectiveStatus === 'live')
    ) {
      const explicitLeaveResult = await this.prisma.result.findUnique({
        where: { room_id_member_id: { room_id: room.id, member_id: member.id } },
        select: { left_early: true },
      });
      if (explicitLeaveResult?.left_early) {
        detachEarlyListeners();
        this.closeWithError(
          socket,
          WS_CLOSE_FORBIDDEN,
          'FORBIDDEN',
          'Runner has already left this race.',
        );
        return;
      }
      const updated = await this.prisma.member.updateMany({
        where: { id: member.id, left_at: { not: null }, removed: false },
        data: { left_at: null },
      });
      reconnectedFromDisconnected = reconnectedFromDisconnected || updated.count > 0;
    }

    const client: ConnectedClient = {
      socket,
      roomId: room.id,
      memberId: member.id,
      subjectId: subject.sub,
      channel: parsed.channel,
      premium: subject.premium,
      rateTimestamps: [],
    };
    this.clients.add(client);

    detachEarlyListeners();

    socket.on('close', () => {
      this.handleDisconnect(client).catch((err) => {
        this.logger.warn(
          { room_id: client.roomId, err: err instanceof Error ? err.message : String(err) },
          'Error handling WS disconnect',
        );
      });
    });

    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      this.handleMessage(client, raw).catch((err) => {
        this.logger.warn(
          { room_id: client.roomId, err: err instanceof Error ? err.message : String(err) },
          'Error handling WS message',
        );
      });
    });

    if (closedDuringHandshake) {
      await this.handleDisconnect(client);
      return;
    }

    if (parsed.channel === 'main') {
      const cfg = await this.roomConfigService.getSettings();
      await this.prisma.member
        .updateMany({
          where: { id: member.id },
          data: { connected: true, disconnected_at: null, last_seen_at: now },
        })
        .catch(() => undefined);

      await this.redis.setMemberPresence(room.id, member.id, {
        state: 'active',
        connected: true,
        last_seen_ms: now.getTime(),
      });

      if (effectiveStatus === 'countdown' || effectiveStatus === 'live') {
        await this.roomsService.clearDisconnectFinishGraceIfUnfinished(room.id, member.id);
      }

      // Ensure Redis state is present and fresh
      const refreshedMembers = await this.prisma.member.findMany({
        where:
          effectiveStatus === 'lobby'
            ? { room_id: room.id, left_at: null, removed: false }
            : {
                room_id: room.id,
                removed: false,
                OR: [{ left_at: null }, ...(room.go_at ? [{ left_at: { gte: room.go_at } }] : [])],
              },
        orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
      });

      const snapshot: RedisRoomStateSnapshot = {
        id: room.id,
        code: room.code,
        host_member_id: room.host_member_id,
        mode: room.mode as RoomMode,
        target_value: room.target_value,
        title: room.title ?? buildRoomTitle(room.mode as RoomMode, room.target_value),
        slots: room.slots,
        status: effectiveStatus,
        live_mode: room.live_mode as LiveMode | null,
        event_version: room.event_version,
        go_at: room.go_at ? room.go_at.toISOString() : null,
        finished_at: room.finished_at ? room.finished_at.toISOString() : null,
        members: refreshedMembers.map((m) => ({
          id: m.id,
          subject_id: m.subject_id,
          subject_type: m.subject_type as SubjectType,
          name: m.name,
          color: m.color,
          premium: m.premium,
          is_host: m.id === room.host_member_id,
          connected: m.id === member.id ? true : m.connected,
          joined_at: m.joined_at.toISOString(),
          left_at: m.left_at ? m.left_at.toISOString() : null,
        })),
      };
      await this.redis.setRoomState(room.id, snapshot, ROOM_REDIS_FINISH_TTL_S);

      if (reconnectedFromDisconnected) {
        const progress = await this.redis.getMemberProgress(room.id, member.id);
        await this.redis.publishRoomFanout({
          roomId: room.id,
          channel: 'main',
          payload: {
            type: 'member_state',
            room_id: room.id,
            member_id: member.id,
            state: 'active',
            distance_m: progress?.distance_m ?? 0,
            server_time: now.toISOString(),
          },
        });
      }

      if (effectiveStatus === 'lobby') {
        const lobbyPayload = this.buildLobbyPayload(snapshot, cfg, client.memberId, now);
        this.sendJson(socket, lobbyPayload);
        // Notify other lobby peers if this runner just reconnected
        await this.redis.publishRoomFanout({
          roomId: room.id,
          channel: 'main',
          excludeMemberId: client.memberId,
          payload: this.buildLobbyPayload(snapshot, cfg, undefined, now),
        });
      } else if (effectiveStatus === 'countdown' && room.go_at) {
        this.sendJson(socket, {
          type: 'countdown',
          room_id: room.id,
          version: room.event_version,
          go_at: room.go_at.toISOString(),
          server_time: now.toISOString(),
          start_at_ms: room.go_at.getTime(),
          server_now_ms: now.getTime(),
          seconds: cfg.countdown_seconds,
          live_mode: room.live_mode,
          live_positions_mode: room.live_mode,
        });
      } else if (effectiveStatus === 'live') {
        if (room.live_mode === 'live') {
          const [allProgress, allPresence] = await Promise.all([
            this.redis.getAllProgress(room.id),
            this.redis.getAllPresence(room.id),
          ]);
          const version = await this.redis.nextWsVersion(room.id, room.event_version);
          const baseEnvelope = this.buildEnrichedStandingsEnvelope(
            snapshot,
            allProgress,
            allPresence,
            now,
            version,
          );
          this.sendJson(socket, personalizeStandingsPayload(baseEnvelope, member.id));
          await this.redis.publishRoomFanout({
            roomId: room.id,
            channel: 'main',
            excludeMemberId: member.id,
            payload: baseEnvelope,
          });
        } else {
          const own = await this.redis.getMemberProgress(room.id, member.id);
          const version = await this.redis.nextWsVersion(room.id, room.event_version);
          this.sendJson(
            socket,
            this.buildResultsOnlyProgressAck(
              snapshot,
              cfg,
              member.id,
              own?.distance_m ?? 0,
              version,
              now,
            ),
          );
        }
      }
    } else if (parsed.channel === 'paths' && room.live_mode === 'live') {
      // Replay any existing other-member path points to newly connected premium viewer
      for (const m of activeMembers) {
        if (m.id === member.id) continue;
        const points = await this.redis.getMemberPathPoints(room.id, m.id);
        if (points.length > 0) {
          this.sendJson(socket, {
            type: 'path',
            room_id: room.id,
            member_id: m.id,
            points,
          });
        }
      }
    }

    // Process any frames that arrived while async connection setup was completing.
    for (const frame of pendingFrames) {
      if (socket.readyState !== WebSocket.OPEN) break;
      await this.handleMessage(client, frame);
    }
  }

  private async handleDisconnect(client: ConnectedClient): Promise<void> {
    this.clients.delete(client);
    if (client.channel !== 'main') return;

    const existing = await this.redis.getMemberPresence(client.roomId, client.memberId);
    if (!existing) return;

    const stillConnectedLocally = Array.from(this.clients).some(
      (c) => c.roomId === client.roomId && c.memberId === client.memberId && c.channel === 'main',
    );
    if (stillConnectedLocally) return;

    const now = new Date();
    const state = await this.loadRoomState(client.roomId).catch(() => null);
    const cfg = await this.roomConfigService.getSettings();
    const effectiveStatus = state
      ? deriveRoomStatus(
          state.status,
          state.go_at ? new Date(state.go_at) : null,
          now,
          state.mode,
          state.target_value,
          cfg.race_timeout_s,
          state.finish_grace_until ? new Date(state.finish_grace_until) : null,
        )
      : null;

    const nextPresenceState: RedisMemberPresence['state'] =
      existing.state === 'left'
        ? 'left'
        : effectiveStatus === 'live'
          ? 'disconnected'
          : existing.state;

    await this.redis.setMemberPresence(client.roomId, client.memberId, {
      state: nextPresenceState,
      connected: false,
      last_seen_ms: existing.last_seen_ms,
    });
    await this.prisma.member
      .updateMany({
        where: { id: client.memberId },
        data: { connected: false, disconnected_at: now },
      })
      .catch(() => undefined);

    if (state && effectiveStatus) {
      if (effectiveStatus === 'lobby' || effectiveStatus === 'live') {
        const updatedState: RedisRoomStateSnapshot = {
          ...state,
          status: effectiveStatus,
          members: state.members.map((m) =>
            m.id === client.memberId ? { ...m, connected: false } : m,
          ),
        };
        await this.redis.setRoomState(client.roomId, updatedState, ROOM_REDIS_FINISH_TTL_S);
        if (effectiveStatus === 'lobby') {
          await this.redis.publishRoomFanout({
            roomId: client.roomId,
            channel: 'main',
            payload: this.buildLobbyPayload(updatedState, cfg, undefined, now),
          });
        } else {
          if (nextPresenceState === 'disconnected') {
            const prog = await this.redis.getMemberProgress(client.roomId, client.memberId);
            await this.redis.publishRoomFanout({
              roomId: client.roomId,
              channel: 'main',
              payload: {
                type: 'member_state',
                room_id: client.roomId,
                member_id: client.memberId,
                state: 'disconnected',
                distance_m: prog?.distance_m ?? 0,
                server_time: now.toISOString(),
              },
            });
          }
          if (updatedState.live_mode === 'live') {
            const [allProgress, allPresence] = await Promise.all([
              this.redis.getAllProgress(client.roomId),
              this.redis.getAllPresence(client.roomId),
            ]);
            allPresence[client.memberId] = {
              state: nextPresenceState,
              connected: false,
              last_seen_ms: existing.last_seen_ms,
            };
            const version = await this.redis.nextWsVersion(
              client.roomId,
              updatedState.event_version ?? 1,
            );
            await this.redis.publishRoomFanout({
              roomId: client.roomId,
              channel: 'main',
              payload: this.buildEnrichedStandingsEnvelope(
                updatedState,
                allProgress,
                allPresence,
                now,
                version,
              ),
            });
          }
          await this.roomsService.syncDisconnectFinishGrace(client.roomId);
        }
      }
    }
  }

  private async handleMessage(
    client: ConnectedClient,
    raw: Buffer | ArrayBuffer | Buffer[],
  ): Promise<void> {
    const byteLength = this.getByteLength(raw);
    if (isWsFrameOversized(byteLength)) {
      this.closeWithError(
        client.socket,
        WS_CLOSE_TOO_LARGE,
        'PAYLOAD_TOO_LARGE',
        'Frame exceeds 1024 bytes.',
      );
      return;
    }

    const nowMs = Date.now();
    const rate = evaluateWsRateLimit(client.rateTimestamps, nowMs);
    client.rateTimestamps = rate.updatedTimestamps;
    if (!rate.allowed) {
      this.closeWithError(
        client.socket,
        WS_CLOSE_POLICY_VIOLATION,
        'RATE_LIMITED',
        'Message rate limit exceeded (max 10/s).',
      );
      return;
    }

    if (client.channel === 'paths') {
      // /paths is receive-only for premium viewers
      return;
    }

    let msg: IncomingProgressFrame;
    try {
      const text = this.rawToString(raw);
      msg = JSON.parse(text) as IncomingProgressFrame;
    } catch {
      this.sendJson(client.socket, {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: 'Invalid JSON payload.',
      });
      return;
    }

    const prevPresence = await this.redis.getMemberPresence(client.roomId, client.memberId);
    const wasDisconnected =
      prevPresence?.state === 'disconnected' || prevPresence?.connected === false;

    // Update presence heartbeat timestamp on any valid JSON message
    await this.redis.setMemberPresence(client.roomId, client.memberId, {
      state: 'active',
      connected: true,
      last_seen_ms: nowMs,
    });

    const nowDateForPresence = new Date(nowMs);
    if (wasDisconnected) {
      await this.prisma.member
        .updateMany({
          where: { id: client.memberId, left_at: null, removed: false },
          data: { connected: true, disconnected_at: null, last_seen_at: nowDateForPresence },
        })
        .catch(() => undefined);
      await this.roomsService.clearDisconnectFinishGraceIfUnfinished(
        client.roomId,
        client.memberId,
      );
      const stateForReconnect = await this.loadRoomState(client.roomId).catch(() => null);
      if (stateForReconnect) {
        await this.redis.setRoomState(
          client.roomId,
          {
            ...stateForReconnect,
            members: stateForReconnect.members.map((m) =>
              m.id === client.memberId ? { ...m, connected: true } : m,
            ),
          },
          ROOM_REDIS_FINISH_TTL_S,
        );
      }
      const prog = await this.redis.getMemberProgress(client.roomId, client.memberId);
      await this.redis.publishRoomFanout({
        roomId: client.roomId,
        channel: 'main',
        payload: {
          type: 'member_state',
          room_id: client.roomId,
          member_id: client.memberId,
          state: 'active',
          distance_m: prog?.distance_m ?? 0,
          server_time: nowDateForPresence.toISOString(),
        },
      });
    } else if (!prevPresence || nowMs - prevPresence.last_seen_ms >= 5_000) {
      await this.prisma.member
        .updateMany({
          where: { id: client.memberId, left_at: null, removed: false },
          data: { last_seen_at: nowDateForPresence },
        })
        .catch(() => undefined);
    }

    if (msg.type === 'heartbeat' || msg.type === 'ping') {
      this.sendJson(client.socket, {
        type: 'pong',
        server_time: new Date(nowMs).toISOString(),
        server_now_ms: nowMs,
      });
      return;
    }

    if (msg.type === 'subscribe') {
      const state = await this.loadRoomState(client.roomId);
      if (!state) return;
      const cfg = await this.roomConfigService.getSettings();
      const nowDate = new Date(nowMs);
      const effectiveStatus = deriveRoomStatus(
        state.status,
        state.go_at ? new Date(state.go_at) : null,
        nowDate,
        state.mode,
        state.target_value,
        cfg.race_timeout_s,
      );
      if (effectiveStatus === 'lobby') {
        this.sendJson(client.socket, this.buildLobbyPayload(state, cfg, client.memberId, nowDate));
      } else if (effectiveStatus === 'countdown' && state.go_at) {
        this.sendJson(client.socket, {
          type: 'countdown',
          room_id: state.id,
          version: state.event_version ?? 1,
          go_at: state.go_at,
          server_time: nowDate.toISOString(),
          start_at_ms: new Date(state.go_at).getTime(),
          server_now_ms: nowMs,
          seconds: cfg.countdown_seconds,
          live_mode: state.live_mode,
          live_positions_mode: state.live_mode,
        });
      } else if (effectiveStatus === 'live') {
        if (state.live_mode === 'live') {
          const [allProgress, allPresence] = await Promise.all([
            this.redis.getAllProgress(state.id),
            this.redis.getAllPresence(state.id),
          ]);
          const version = await this.redis.nextWsVersion(state.id, state.event_version ?? 1);
          const baseEnvelope = this.buildEnrichedStandingsEnvelope(
            state,
            allProgress,
            allPresence,
            nowDate,
            version,
          );
          this.sendJson(client.socket, personalizeStandingsPayload(baseEnvelope, client.memberId));
        } else {
          const own = await this.redis.getMemberProgress(state.id, client.memberId);
          const version = await this.redis.nextWsVersion(state.id, state.event_version ?? 1);
          this.sendJson(
            client.socket,
            this.buildResultsOnlyProgressAck(
              state,
              cfg,
              client.memberId,
              own?.distance_m ?? 0,
              version,
              nowDate,
            ),
          );
        }
      }
      return;
    }

    if (msg.type === 'path') {
      const state = await this.loadRoomState(client.roomId);
      if (
        !state ||
        state.live_mode !== 'live' ||
        state.status === 'finished' ||
        state.status === 'cancelled'
      ) {
        return;
      }
      const points = this.extractPathPoints(msg, nowMs);
      if (points.length > 0) {
        await this.handleIncomingPathPoints(state, client.memberId, points);
      }
      return;
    }

    if (msg.type !== 'progress') {
      this.sendJson(client.socket, {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: 'Unsupported message type.',
      });
      return;
    }

    const distanceM = msg.distance_m;
    if (typeof distanceM !== 'number' || !Number.isFinite(distanceM)) {
      this.sendJson(client.socket, {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: 'distance_m must be a finite number.',
      });
      return;
    }

    const state = await this.loadRoomState(client.roomId);
    if (!state) return;

    const cfg = await this.roomConfigService.getSettings();
    const nowDate = new Date(nowMs);
    const goAtMs = state.go_at ? new Date(state.go_at).getTime() : Number.POSITIVE_INFINITY;
    const effectiveStatus = deriveRoomStatus(
      state.status,
      state.go_at ? new Date(state.go_at) : null,
      nowDate,
      state.mode,
      state.target_value,
      cfg.race_timeout_s,
    );

    if (effectiveStatus === 'finished' && state.status !== 'finished') {
      await this.roomsService.tryFinalizeRoom(state.id);
      return;
    }

    if (state.status === 'countdown' && effectiveStatus === 'live') {
      state.status = 'live';
      await this.prisma.room.updateMany({
        where: { id: state.id, status: 'countdown' },
        data: { status: 'live' },
      });
      await this.redis.setRoomState(state.id, state, ROOM_REDIS_FINISH_TTL_S);
    }

    const prev = await this.redis.getMemberProgress(state.id, client.memberId);
    const prevDistanceM = prev?.distance_m ?? 0;
    const prevObservedAtMs = prev?.updated_at_ms ?? null;
    const rejectedJumps = prev?.rejected_jumps ?? 0;

    const evaluation = evaluateProgressUpdate({
      prevDistanceM,
      prevObservedAtMs,
      newDistanceM: distanceM,
      observedAtMs: nowMs,
      goAtMs,
      roomFinished: effectiveStatus === 'finished' || effectiveStatus === 'cancelled',
      memberFinished:
        Boolean(prev?.finished) || (prev?.finish_s !== null && prev?.finish_s !== undefined),
    });

    if (!evaluation.accepted) {
      if (evaluation.reason === 'SPEED_JUMP') {
        const nextRejected = rejectedJumps + 1;
        this.metrics.progressSpeedJumpsTotal.inc();
        await this.redis.setMemberProgress(state.id, client.memberId, {
          distance_m: prevDistanceM,
          updated_at_ms: prevObservedAtMs ?? nowMs,
          finish_s: prev?.finish_s ?? null,
          rejected_jumps: nextRejected,
        });
        this.sendJson(client.socket, {
          type: 'progress_rejected',
          room_id: state.id,
          reason: 'SPEED_JUMP',
          distance_m: prevDistanceM,
          rejected_jumps: nextRejected,
          server_time: nowDate.toISOString(),
        });
      }
      return;
    }

    let finishS = prev?.finish_s ?? null;
    let reachedTargetNow = false;
    if (
      state.mode === 'distance' &&
      finishS === null &&
      evaluation.distanceM >= state.target_value
    ) {
      finishS = computeDistanceFinishSeconds(nowMs, goAtMs);
      reachedTargetNow = true;
    }

    const updatedProgress: RedisMemberProgress = {
      distance_m: evaluation.distanceM,
      updated_at_ms: evaluation.observedAtMs,
      finish_s: finishS,
      rejected_jumps: rejectedJumps,
      finished: prev?.finished || reachedTargetNow,
    };
    await this.redis.setMemberProgress(state.id, client.memberId, updatedProgress);

    if (reachedTargetNow) {
      await this.prisma.result.upsert({
        where: { room_id_member_id: { room_id: state.id, member_id: client.memberId } },
        create: {
          room_id: state.id,
          member_id: client.memberId,
          distance_m: evaluation.distanceM,
          finish_s: finishS,
          left_early: false,
        },
        update: {
          distance_m: evaluation.distanceM,
          finish_s: finishS,
        },
      });
    }

    const version = await this.redis.nextWsVersion(state.id, state.event_version ?? 1);

    // Send runner's own distance echo
    if (state.live_mode === 'live') {
      this.sendJson(client.socket, {
        type: 'progress_ack',
        room_id: state.id,
        member_id: client.memberId,
        distance_m: evaluation.distanceM,
        accepted: true,
        server_time: nowDate.toISOString(),
        version,
        server_now_ms: nowDate.getTime(),
      });
    } else {
      this.sendJson(
        client.socket,
        this.buildResultsOnlyProgressAck(
          state,
          cfg,
          client.memberId,
          evaluation.distanceM,
          version,
          nowDate,
        ),
      );
    }

    // Only live rooms get standings and optional premium paths
    if (state.live_mode === 'live') {
      const [allProgress, allPresence] = await Promise.all([
        this.redis.getAllProgress(state.id),
        this.redis.getAllPresence(state.id),
      ]);
      allProgress[client.memberId] = updatedProgress;
      const baseEnvelope = this.buildEnrichedStandingsEnvelope(
        state,
        allProgress,
        allPresence,
        nowDate,
        version,
      );
      await this.redis.publishRoomFanout({
        roomId: state.id,
        channel: 'main',
        payload: baseEnvelope,
      });

      const points = this.extractPathPoints(msg, nowMs);
      if (points.length > 0) {
        await this.handleIncomingPathPoints(state, client.memberId, points);
      }
    }

    if (reachedTargetNow) {
      await this.roomsService.tryFinalizeRoom(state.id);
    }
  }

  @Interval(1000)
  async sweepSilentMembers(): Promise<number> {
    if (process.env['SKIP_DB_CONNECT'] === 'true' || process.env['SKIP_REDIS_CONNECT'] === 'true') {
      return 0;
    }

    const roomIds = await this.redis.getActiveRoomIds();
    if (roomIds.length === 0) return 0;

    const cfg = await this.roomConfigService.getSettings();
    const presenceTimeoutS = cfg.presence_timeout_s;
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    let markedLeft = 0;

    for (const roomId of roomIds) {
      const state = await this.loadRoomState(roomId);
      if (!state) continue;

      const effectiveStatus = deriveRoomStatus(
        state.status,
        state.go_at ? new Date(state.go_at) : null,
        nowDate,
        state.mode,
        state.target_value,
        cfg.race_timeout_s,
        state.finish_grace_until ? new Date(state.finish_grace_until) : null,
      );

      if (effectiveStatus === 'lobby') {
        const presenceMap = await this.redis.getAllPresence(roomId);
        for (const member of state.members) {
          if (member.left_at !== null) continue;
          const pres = presenceMap[member.id];
          if (!pres || pres.state !== 'active' || pres.connected) continue;
          if (!isMemberSilent(pres.last_seen_ms, nowMs, presenceTimeoutS)) {
            continue;
          }
          const removed = await this.roomsService.removeSilentLobbyMember(
            roomId,
            member.id,
            nowDate,
          );
          if (removed) {
            markedLeft += 1;
          }
        }
        continue;
      }

      if (effectiveStatus !== 'live') {
        continue;
      }

      const [presenceMap, progressMap] = await Promise.all([
        this.redis.getAllPresence(roomId),
        this.redis.getAllProgress(roomId),
      ]);

      for (const member of state.members) {
        if (member.left_at !== null) continue;
        const pres = presenceMap[member.id];
        if (!pres || pres.state !== 'active') continue;
        if (!isMemberSilent(pres.last_seen_ms, nowMs, presenceTimeoutS)) {
          continue;
        }

        const updated = await this.prisma.member.updateMany({
          where: { id: member.id, left_at: null, removed: false, connected: true },
          data: { connected: false, disconnected_at: nowDate },
        });
        if (updated.count === 0) {
          continue;
        }

        markedLeft += 1;
        await this.redis.setMemberPresence(roomId, member.id, {
          state: 'disconnected',
          connected: false,
          last_seen_ms: pres.last_seen_ms,
        });
        presenceMap[member.id] = {
          state: 'disconnected',
          connected: false,
          last_seen_ms: pres.last_seen_ms,
        };

        const updatedMembers: RedisRoomMemberSnapshot[] = state.members.map((m) =>
          m.id === member.id ? { ...m, connected: false } : m,
        );
        await this.redis.setRoomState(
          roomId,
          { ...state, status: effectiveStatus, members: updatedMembers },
          ROOM_REDIS_FINISH_TTL_S,
        );

        const lastDistanceM = progressMap[member.id]?.distance_m ?? 0;
        await this.redis.publishRoomFanout({
          roomId,
          channel: 'main',
          payload: {
            type: 'member_state',
            room_id: roomId,
            member_id: member.id,
            state: 'disconnected',
            distance_m: lastDistanceM,
            server_time: nowDate.toISOString(),
          },
        });
        const nextState: RedisRoomStateSnapshot = {
          ...state,
          status: effectiveStatus,
          members: updatedMembers,
        };
        if (effectiveStatus === 'live' && nextState.live_mode === 'live') {
          const nextVersion = await this.redis.nextWsVersion(roomId, nextState.event_version ?? 1);
          await this.redis.publishRoomFanout({
            roomId,
            channel: 'main',
            payload: this.buildEnrichedStandingsEnvelope(
              nextState,
              progressMap,
              presenceMap,
              nowDate,
              nextVersion,
            ),
          });
        }
        await this.roomsService.syncDisconnectFinishGrace(roomId);
      }
    }

    return markedLeft;
  }

  private handleFanoutEvent(event: RoomFanoutEvent): void {
    if (event.channel === 'control' && event.closeMemberIds && event.closeMemberIds.length > 0) {
      const targetIds = new Set(event.closeMemberIds);
      for (const client of this.clients) {
        if (client.roomId === event.roomId && targetIds.has(client.memberId)) {
          this.closeWithError(
            client.socket,
            event.closeCode ?? WS_CLOSE_FORBIDDEN,
            'FORBIDDEN',
            event.closeReason ?? 'Access revoked.',
          );
        }
      }
      return;
    }

    if (event.channel === 'control' && event.closeCode) {
      // Close all /paths sockets when a guest joins or room becomes results_only
      for (const client of this.clients) {
        if (client.roomId === event.roomId && client.channel === 'paths') {
          this.closeWithError(
            client.socket,
            event.closeCode,
            'FORBIDDEN',
            event.closeReason ?? 'Paths channel unavailable for results_only room.',
          );
        }
      }
      return;
    }

    if (!event.payload) return;
    const isLobbyBroadcast =
      event.channel === 'main' &&
      event.payload['type'] === 'lobby' &&
      Array.isArray(event.payload['runners']);
    const isStandingsBroadcast =
      event.channel === 'main' &&
      event.payload['type'] === 'standings' &&
      Array.isArray(event.payload['runners']);
    const hostRunnerId =
      typeof event.payload['host_runner_id'] === 'string'
        ? (event.payload['host_runner_id'] as string)
        : null;
    const serialized =
      isLobbyBroadcast || isStandingsBroadcast ? '' : JSON.stringify(event.payload);

    for (const client of this.clients) {
      if (client.roomId !== event.roomId || client.channel !== event.channel) {
        continue;
      }
      if (event.channel === 'paths') {
        if (!client.premium || client.memberId === event.excludeMemberId) {
          continue;
        }
      } else if (event.excludeMemberId && client.memberId === event.excludeMemberId) {
        continue;
      }
      if (client.socket.readyState === WebSocket.OPEN) {
        if (isLobbyBroadcast) {
          const runners = (event.payload['runners'] as Array<Record<string, unknown>>).map((r) => ({
            ...r,
            is_you: r['runner_id'] === client.memberId,
          }));
          client.socket.send(
            JSON.stringify({
              ...event.payload,
              me: {
                runner_id: client.memberId,
                is_host: client.memberId === hostRunnerId,
              },
              runners,
            }),
          );
        } else if (isStandingsBroadcast) {
          client.socket.send(
            JSON.stringify(personalizeStandingsPayload(event.payload, client.memberId)),
          );
        } else {
          client.socket.send(serialized);
        }
      }
    }
  }

  private async handleIncomingPathPoints(
    state: RedisRoomStateSnapshot,
    memberId: string,
    points: RedisPathPoint[],
  ): Promise<void> {
    if (state.live_mode !== 'live') return;
    const hasPremiumParticipant =
      state.members.some((m) => m.premium && m.subject_type === 'user') ||
      Array.from(this.clients).some(
        (c) => c.roomId === state.id && c.channel === 'paths' && c.premium,
      );
    if (!hasPremiumParticipant) return;

    await this.redis.appendMemberPathPoints(state.id, memberId, points);
    await this.redis.publishRoomFanout({
      roomId: state.id,
      channel: 'paths',
      excludeMemberId: memberId,
      payload: {
        type: 'path',
        room_id: state.id,
        member_id: memberId,
        points,
      },
    });
  }

  private async loadRoomState(roomId: string): Promise<RedisRoomStateSnapshot | null> {
    const cached = await this.redis.getRoomState(roomId);
    if (cached) return cached;

    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
      include: {
        members: {
          orderBy: [{ joined_at: 'asc' }, { id: 'asc' }],
        },
      },
    });
    if (!room) return null;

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
      members: room.members
        .filter((m) => !m.removed)
        .map((m) => ({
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

  private buildLobbyPayload(
    snapshot: RedisRoomStateSnapshot,
    cfg: RoomSettingsConfig,
    viewerMemberId?: string,
    now = new Date(),
  ): Record<string, unknown> {
    const active = snapshot.members.filter((m) => m.left_at === null);
    const joined = active.length;
    const uiTarget = formatUiTarget(snapshot.mode, snapshot.target_value);
    const liveModeNow = decideLiveMode(active.map((m) => ({ subjectType: m.subject_type })));
    const modeNotice =
      liveModeNow === 'live'
        ? { level: 'ok' as const, text: cfg.live_mode_text }
        : { level: 'info' as const, text: cfg.results_only_mode_text };

    return {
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
      me: viewerMemberId
        ? { runner_id: viewerMemberId, is_host: viewerMemberId === snapshot.host_member_id }
        : null,
      version: snapshot.event_version ?? 1,
      server_now_ms: now.getTime(),
      runners: active.map((m) => ({
        runner_id: m.id,
        display_name: m.name,
        initial: extractInitial(m.name),
        is_host: m.is_host,
        is_you: viewerMemberId ? m.id === viewerMemberId : false,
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
    };
  }

  private buildStandingsFromSnapshot(
    snapshot: RedisRoomStateSnapshot,
    progressMap: Record<string, RedisMemberProgress>,
  ) {
    return computeStandings(
      snapshot.mode,
      snapshot.target_value,
      snapshot.members.map((m) => {
        const prog = progressMap[m.id];
        return {
          memberId: m.id,
          name: m.name,
          color: m.color,
          distanceM: prog?.distance_m ?? 0,
          finishS: prog?.finish_s ?? null,
          leftEarly: m.left_at !== null,
        };
      }),
    );
  }

  private buildEnrichedStandingsEnvelope(
    snapshot: RedisRoomStateSnapshot,
    progressMap: Record<string, RedisMemberProgress>,
    presenceMap: Record<string, RedisMemberPresence>,
    now: Date,
    version: number,
  ): Record<string, unknown> {
    const goAtMs = snapshot.go_at ? Date.parse(snapshot.go_at) : null;
    const serverNowMs = now.getTime();
    const legacyStandings = this.buildStandingsFromSnapshot(snapshot, progressMap);
    const runners = buildEnrichedRunners({
      mode: snapshot.mode,
      targetValue: snapshot.target_value,
      goAtMs: goAtMs !== null && Number.isFinite(goAtMs) ? goAtMs : null,
      serverNowMs,
      runners: snapshot.members.map((m) => {
        const prog = progressMap[m.id];
        const pres = presenceMap[m.id];
        return {
          runner_id: m.id,
          display_name: m.name,
          color: m.color,
          distance_m: prog?.distance_m ?? 0,
          finish_s: prog?.finish_s ?? null,
          left_at: m.left_at,
          connected: pres ? pres.connected : (m.connected ?? true),
        };
      }),
    });

    return {
      type: 'standings',
      room_id: snapshot.id,
      version,
      server_time: now.toISOString(),
      server_now_ms: serverNowMs,
      race: buildRaceMeta(snapshot.mode, snapshot.target_value, snapshot.status),
      me_runner_id: null,
      runners,
      standings: legacyStandings,
    };
  }

  private buildResultsOnlyProgressAck(
    snapshot: RedisRoomStateSnapshot,
    cfg: RoomSettingsConfig,
    memberId: string,
    distanceM: number,
    version: number,
    now: Date,
  ): Record<string, unknown> {
    const goAtMs = snapshot.go_at ? Date.parse(snapshot.go_at) : null;
    const serverNowMs = now.getTime();
    return {
      type: 'progress_ack',
      room_id: snapshot.id,
      member_id: memberId,
      distance_m: distanceM,
      accepted: true,
      server_time: now.toISOString(),
      version,
      server_now_ms: serverNowMs,
      race: buildRaceMeta(snapshot.mode, snapshot.target_value, snapshot.status),
      me_runner_id: memberId,
      progress_pct: computeProgressPct({
        mode: snapshot.mode,
        targetValue: snapshot.target_value,
        distanceM,
        finished: snapshot.mode === 'distance' && distanceM >= snapshot.target_value,
        goAtMs: goAtMs !== null && Number.isFinite(goAtMs) ? goAtMs : null,
        serverNowMs,
      }),
      live_positions_mode: 'results_only',
      mode_notice: cfg.results_only_mode_text,
      runners: [],
    };
  }

  private extractPathPoints(msg: IncomingProgressFrame, defaultT: number): RedisPathPoint[] {
    const out: RedisPathPoint[] = [];
    const pushPoint = (lat: unknown, lng: unknown, t: unknown) => {
      if (
        typeof lat === 'number' &&
        typeof lng === 'number' &&
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= -90 &&
        lat <= 90 &&
        lng >= -180 &&
        lng <= 180
      ) {
        out.push({
          lat,
          lng,
          t: typeof t === 'number' && Number.isFinite(t) ? t : defaultT,
        });
      }
    };

    if (msg.lat !== undefined || msg.lng !== undefined) {
      pushPoint(msg.lat, msg.lng, msg.t);
    }
    if (Array.isArray(msg.points)) {
      for (const item of msg.points) {
        if (item && typeof item === 'object') {
          const p = item as { lat?: unknown; lng?: unknown; t?: unknown };
          pushPoint(p.lat, p.lng, p.t);
        }
      }
    }
    return out;
  }

  private extractToken(
    queryToken: string | null,
    rawAuth: string | string[] | undefined,
  ): string | null {
    if (queryToken) {
      return queryToken;
    }
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      return token.length > 0 ? token : null;
    }
    return null;
  }

  private getByteLength(raw: Buffer | ArrayBuffer | Buffer[]): number {
    if (Buffer.isBuffer(raw)) {
      return raw.byteLength;
    }
    if (Array.isArray(raw)) {
      return raw.reduce((sum, buf) => sum + buf.byteLength, 0);
    }
    return raw.byteLength;
  }

  private rawToString(raw: Buffer | ArrayBuffer | Buffer[]): string {
    if (Buffer.isBuffer(raw)) {
      return raw.toString('utf8');
    }
    if (Array.isArray(raw)) {
      return Buffer.concat(raw).toString('utf8');
    }
    return Buffer.from(raw).toString('utf8');
  }

  private sendJson(socket: WebSocket, payload: Record<string, unknown>): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }

  private closeWithError(
    socket: WebSocket,
    code: number,
    errorCode: string,
    message: string,
  ): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'error', code: errorCode, message }));
    }
    socket.close(code, errorCode);
  }
}
