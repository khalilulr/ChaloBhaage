import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';
import { AppConfig } from '../common/config/app.config';
import { LiveMode, RoomMode, RoomStatus } from '../domain';

export const ROOM_REDIS_FINISH_TTL_S = 24 * 60 * 60;
export const ROOM_FANOUT_CHANNEL = 'room:fanout';
export const ROOM_ACTIVE_SET_KEY = 'room:active:ids';

export interface RedisRoomMemberSnapshot {
  id: string;
  subject_id: string;
  subject_type: 'guest' | 'user';
  name: string;
  color: string;
  premium: boolean;
  is_host: boolean;
  connected?: boolean;
  joined_at?: string;
  left_at: string | null;
}

export interface RedisRoomStateSnapshot {
  id: string;
  code: string;
  host_member_id: string | null;
  mode: RoomMode;
  target_value: number;
  title?: string | null;
  slots: number;
  status: RoomStatus;
  live_mode: LiveMode | null;
  event_version?: number;
  go_at: string | null;
  finished_at: string | null;
  finish_grace_until?: string | null;
  members: RedisRoomMemberSnapshot[];
}

export interface RedisMemberProgress {
  distance_m: number;
  updated_at_ms: number;
  finish_s: number | null;
  rejected_jumps: number;
  finished?: boolean;
}

export interface RedisMemberPresence {
  state: 'active' | 'disconnected' | 'left';
  connected: boolean;
  last_seen_ms: number;
}

export interface RedisPathPoint {
  lat: number;
  lng: number;
  t: number;
}

export interface RoomFanoutEvent {
  roomId: string;
  channel: 'main' | 'paths' | 'control';
  excludeMemberId?: string;
  closeMemberIds?: string[];
  closeCode?: number;
  closeReason?: string;
  payload?: Record<string, unknown>;
}

export function roomStateKey(roomId: string): string {
  return `room:${roomId}:state`;
}

export function roomProgressKey(roomId: string): string {
  return `room:${roomId}:progress`;
}

export function roomPresenceKey(roomId: string): string {
  return `room:${roomId}:presence`;
}

export function roomPathKey(roomId: string, memberId: string): string {
  return `room:${roomId}:paths:${memberId}`;
}

export function roomWsVersionKey(roomId: string): string {
  return `room:${roomId}:ws_version`;
}

const NEXT_VERSION_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local fl = tonumber(ARGV[1])
if cur < fl then cur = fl end
local nxt = cur + 1
redis.call('SET', KEYS[1], nxt, 'EX', tonumber(ARGV[2]))
return nxt
`;

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private subscriber: Redis | null = null;
  private readonly fanoutListeners = new Set<(event: RoomFanoutEvent) => void>();
  private readonly localWsVersions = new Map<string, number>();

  constructor(private readonly config: AppConfig) {}

  async onModuleInit(): Promise<void> {
    if (process.env['SKIP_REDIS_CONNECT'] === 'true') {
      return;
    }

    const client = new Redis(this.config.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
    });
    client.on('error', (err) => {
      this.logger.warn({ err: err.message }, 'Redis client error');
    });
    this.client = client;
    await client.connect();

    const subscriber = client.duplicate({
      lazyConnect: true,
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
    subscriber.on('error', (err) => {
      this.logger.warn({ err: err.message }, 'Redis subscriber error');
    });
    subscriber.on('message', (channel, message) => {
      if (channel !== ROOM_FANOUT_CHANNEL) return;
      try {
        const event = JSON.parse(message) as RoomFanoutEvent;
        for (const listener of this.fanoutListeners) {
          listener(event);
        }
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed to parse room fanout event',
        );
      }
    });
    this.subscriber = subscriber;
    await subscriber.connect();
    await subscriber.subscribe(ROOM_FANOUT_CHANNEL);
  }

  async onModuleDestroy(): Promise<void> {
    this.fanoutListeners.clear();
    if (this.subscriber) {
      await this.subscriber.quit().catch(() => {
        this.subscriber?.disconnect();
      });
      this.subscriber = null;
    }
    if (this.client) {
      await this.client.quit().catch(() => {
        this.client?.disconnect();
      });
      this.client = null;
    }
  }

  onRoomFanout(listener: (event: RoomFanoutEvent) => void): () => void {
    this.fanoutListeners.add(listener);
    return () => {
      this.fanoutListeners.delete(listener);
    };
  }

  async publishRoomFanout(event: RoomFanoutEvent): Promise<void> {
    if (!this.client) return;
    await this.client.publish(ROOM_FANOUT_CHANNEL, JSON.stringify(event));
  }

  getClient(): Redis {
    if (!this.client) {
      throw new Error('Redis client is not initialized.');
    }
    return this.client;
  }

  async ping(): Promise<string> {
    return this.getClient().ping();
  }

  async setRoomState(
    roomId: string,
    state: RedisRoomStateSnapshot,
    ttlSeconds = ROOM_REDIS_FINISH_TTL_S,
  ): Promise<void> {
    if (!this.client) return;
    await this.client.set(roomStateKey(roomId), JSON.stringify(state), 'EX', ttlSeconds);
    if (state.status === 'lobby' || state.status === 'countdown' || state.status === 'live') {
      await this.client.sadd(ROOM_ACTIVE_SET_KEY, roomId);
    } else if (state.status === 'finished' || state.status === 'cancelled') {
      await this.client.srem(ROOM_ACTIVE_SET_KEY, roomId);
    }
  }

  async getRoomState(roomId: string): Promise<RedisRoomStateSnapshot | null> {
    if (!this.client) return null;
    const raw = await this.client.get(roomStateKey(roomId));
    if (!raw) return null;
    return JSON.parse(raw) as RedisRoomStateSnapshot;
  }

  async getActiveRoomIds(): Promise<string[]> {
    if (!this.client) return [];
    return this.client.smembers(ROOM_ACTIVE_SET_KEY);
  }

  async setMemberProgress(
    roomId: string,
    memberId: string,
    progress: RedisMemberProgress,
    ttlSeconds = ROOM_REDIS_FINISH_TTL_S,
  ): Promise<void> {
    if (!this.client) return;
    const key = roomProgressKey(roomId);
    await this.client
      .pipeline()
      .hset(key, memberId, JSON.stringify(progress))
      .expire(key, ttlSeconds)
      .exec();
  }

  async getMemberProgress(roomId: string, memberId: string): Promise<RedisMemberProgress | null> {
    if (!this.client) return null;
    const raw = await this.client.hget(roomProgressKey(roomId), memberId);
    return raw ? (JSON.parse(raw) as RedisMemberProgress) : null;
  }

  async getAllProgress(roomId: string): Promise<Record<string, RedisMemberProgress>> {
    if (!this.client) return {};
    const raw = await this.client.hgetall(roomProgressKey(roomId));
    const out: Record<string, RedisMemberProgress> = {};
    for (const [k, v] of Object.entries(raw)) {
      out[k] = JSON.parse(v) as RedisMemberProgress;
    }
    return out;
  }

  async setMemberPresence(
    roomId: string,
    memberId: string,
    presence: RedisMemberPresence,
    ttlSeconds = ROOM_REDIS_FINISH_TTL_S,
  ): Promise<void> {
    if (!this.client) return;
    const key = roomPresenceKey(roomId);
    await this.client
      .pipeline()
      .hset(key, memberId, JSON.stringify(presence))
      .expire(key, ttlSeconds)
      .exec();
  }

  async getMemberPresence(roomId: string, memberId: string): Promise<RedisMemberPresence | null> {
    if (!this.client) return null;
    const raw = await this.client.hget(roomPresenceKey(roomId), memberId);
    return raw ? (JSON.parse(raw) as RedisMemberPresence) : null;
  }

  async getAllPresence(roomId: string): Promise<Record<string, RedisMemberPresence>> {
    if (!this.client) return {};
    const raw = await this.client.hgetall(roomPresenceKey(roomId));
    const out: Record<string, RedisMemberPresence> = {};
    for (const [k, v] of Object.entries(raw)) {
      out[k] = JSON.parse(v) as RedisMemberPresence;
    }
    return out;
  }

  async appendMemberPathPoints(
    roomId: string,
    memberId: string,
    points: RedisPathPoint[],
    ttlSeconds = ROOM_REDIS_FINISH_TTL_S,
  ): Promise<void> {
    if (!this.client || points.length === 0) return;
    const key = roomPathKey(roomId, memberId);
    const serialized = points.map((p) => JSON.stringify(p));
    await this.client
      .pipeline()
      .rpush(key, ...serialized)
      .expire(key, ttlSeconds)
      .exec();
  }

  async getMemberPathPoints(roomId: string, memberId: string): Promise<RedisPathPoint[]> {
    if (!this.client) return [];
    const items = await this.client.lrange(roomPathKey(roomId, memberId), 0, -1);
    return items.map((item) => JSON.parse(item) as RedisPathPoint);
  }

  async nextWsVersion(
    roomId: string,
    floorVersion = 0,
    ttlSeconds = ROOM_REDIS_FINISH_TTL_S,
  ): Promise<number> {
    if (!this.client) {
      const prev = this.localWsVersions.get(roomId) ?? 0;
      const next = Math.max(prev, floorVersion) + 1;
      this.localWsVersions.set(roomId, next);
      return next;
    }
    try {
      const res = await this.client.eval(
        NEXT_VERSION_LUA,
        1,
        roomWsVersionKey(roomId),
        String(floorVersion),
        String(ttlSeconds),
      );
      return Number(res);
    } catch {
      const prev = this.localWsVersions.get(roomId) ?? 0;
      const next = Math.max(prev, floorVersion) + 1;
      this.localWsVersions.set(roomId, next);
      return next;
    }
  }

  async expireRoomKeysAfterFinish(
    roomId: string,
    memberIds: string[],
    ttlSeconds = ROOM_REDIS_FINISH_TTL_S,
  ): Promise<void> {
    if (!this.client) return;
    const keys = [
      roomStateKey(roomId),
      roomProgressKey(roomId),
      roomPresenceKey(roomId),
      roomWsVersionKey(roomId),
      ...memberIds.map((id) => roomPathKey(roomId, id)),
    ];
    const pipeline = this.client.pipeline();
    for (const key of keys) {
      pipeline.expire(key, ttlSeconds);
    }
    pipeline.srem(ROOM_ACTIVE_SET_KEY, roomId);
    await pipeline.exec();
  }

  async consumeRateLimit(
    key: string,
    limit: number,
    windowS: number,
  ): Promise<{ allowed: boolean; retryAfterS: number }> {
    if (!this.client) {
      return { allowed: true, retryAfterS: 0 };
    }
    try {
      const count = await this.client.incr(key);
      if (count === 1) {
        await this.client.expire(key, windowS);
      }
      if (count > limit) {
        const ttl = await this.client.ttl(key);
        return { allowed: false, retryAfterS: ttl > 0 ? ttl : windowS };
      }
      return { allowed: true, retryAfterS: 0 };
    } catch {
      return { allowed: true, retryAfterS: 0 };
    }
  }
}
