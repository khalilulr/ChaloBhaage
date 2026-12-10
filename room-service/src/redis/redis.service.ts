import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';
import { AppConfig } from '../common/config/app.config';
import { LiveMode, RoomMode, RoomStatus } from '../domain';

export const ROOM_REDIS_FINISH_TTL_S = 24 * 60 * 60;

export interface RedisRoomMemberSnapshot {
  id: string;
  subject_id: string;
  subject_type: 'guest' | 'user';
  name: string;
  color: string;
  premium: boolean;
  is_host: boolean;
  left_at: string | null;
}

export interface RedisRoomStateSnapshot {
  id: string;
  code: string;
  host_member_id: string | null;
  mode: RoomMode;
  target_value: number;
  slots: number;
  status: RoomStatus;
  live_mode: LiveMode | null;
  go_at: string | null;
  finished_at: string | null;
  members: RedisRoomMemberSnapshot[];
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

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;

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
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      await this.client.quit().catch(() => {
        this.client?.disconnect();
      });
      this.client = null;
    }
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
  }

  async getRoomState(roomId: string): Promise<RedisRoomStateSnapshot | null> {
    if (!this.client) return null;
    const raw = await this.client.get(roomStateKey(roomId));
    if (!raw) return null;
    return JSON.parse(raw) as RedisRoomStateSnapshot;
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
      ...memberIds.map((id) => roomPathKey(roomId, id)),
    ];
    const pipeline = this.client.pipeline();
    for (const key of keys) {
      pipeline.expire(key, ttlSeconds);
    }
    await pipeline.exec();
  }
}
