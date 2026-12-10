import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { AppConfig } from '../config/app.config';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

interface MemoryBucket {
  count: number;
  resetAt: number;
}

const REDIS_FIXED_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
return { current, pttl }
`;

@Injectable()
export class RateLimitService implements OnModuleDestroy {
  private readonly logger = new Logger(RateLimitService.name);
  private readonly memoryStore = new Map<string, MemoryBucket>();
  private readonly cleanupTimer: NodeJS.Timeout;
  private redis: Redis | null = null;

  constructor(private readonly config: AppConfig) {
    const redisUrl = this.config.redisUrl;
    if (redisUrl) {
      this.redis = new Redis(redisUrl, {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
      });
      this.redis.on('error', (err) => {
        this.logger.warn(`Redis error: ${err.message}`);
      });
    }

    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [k, entry] of this.memoryStore.entries()) {
        if (entry.resetAt <= now) {
          this.memoryStore.delete(k);
        }
      }
    }, 60_000);
    this.cleanupTimer.unref();
  }

  getMode(): 'redis' | 'memory' {
    return this.redis ? 'redis' : 'memory';
  }

  async consume(
    bucket: string,
    identifier: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitResult> {
    const key = `rl:${bucket}:${identifier}`;
    if (this.redis && this.redis.status === 'ready') {
      try {
        return await this.consumeRedis(key, limit, windowMs);
      } catch (err) {
        this.logger.warn(
          `Redis rate limit failed, falling back to in-memory: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return this.consumeMemory(key, limit, windowMs);
  }

  async checkHealth(timeoutMs = 2_000): Promise<{
    ok: boolean;
    mode: 'redis' | 'memory';
    error?: string;
  }> {
    if (!this.redis) {
      return { ok: true, mode: 'memory' };
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      const pong = await Promise.race([
        this.redis.ping(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Redis ping timed out')),
            timeoutMs,
          );
          timer.unref();
        }),
      ]);
      if (pong !== 'PONG') {
        return {
          ok: false,
          mode: 'redis',
          error: `Unexpected PING reply: ${pong}`,
        };
      }
      return { ok: true, mode: 'redis' };
    } catch (err) {
      return {
        ok: false,
        mode: 'redis',
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  resetMemory(): void {
    this.memoryStore.clear();
  }

  private async consumeRedis(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitResult> {
    if (!this.redis) {
      return this.consumeMemory(key, limit, windowMs);
    }
    const raw = (await this.redis.eval(
      REDIS_FIXED_WINDOW_LUA,
      1,
      key,
      String(windowMs),
    )) as [number | string, number | string];

    const count = Number(raw[0]);
    const rawPttl = Number(raw[1]);
    const pttl = Number.isFinite(rawPttl) && rawPttl > 0 ? rawPttl : windowMs;
    const now = Date.now();
    const resetAtMs = now + pttl;

    return {
      allowed: count <= limit,
      limit,
      remaining: Math.max(0, limit - count),
      resetAtMs,
      retryAfterSeconds: Math.max(1, Math.ceil(pttl / 1000)),
    };
  }

  private consumeMemory(
    key: string,
    limit: number,
    windowMs: number,
  ): RateLimitResult {
    const now = Date.now();
    let entry = this.memoryStore.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      this.memoryStore.set(key, entry);
    }

    entry.count += 1;
    const remainingMs = Math.max(1, entry.resetAt - now);

    return {
      allowed: entry.count <= limit,
      limit,
      remaining: Math.max(0, limit - entry.count),
      resetAtMs: entry.resetAt,
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    };
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.cleanupTimer);
    if (this.redis) {
      try {
        await this.redis.quit();
      } catch {
        this.redis.disconnect();
      }
      this.redis = null;
    }
  }
}
