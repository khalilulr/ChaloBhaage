import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';

interface CacheEntry<T> {
  value: T;
  expiresAtMs: number;
}

@Injectable()
export class RankCacheService {
  private readonly store = new Map<string, CacheEntry<unknown>>();

  constructor(private readonly config: AppConfig) {}

  get<T>(key: string, nowMs = Date.now()): T | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAtMs <= nowMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs = this.config.rankCacheTtlMs, nowMs = Date.now()): void {
    if (ttlMs <= 0) {
      return;
    }
    this.store.set(key, {
      value,
      expiresAtMs: nowMs + ttlMs,
    });
  }

  invalidatePrefix(prefix: string): void {
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
      }
    }
  }

  invalidateUser(userId: string): void {
    this.invalidatePrefix(`areaRanks:${userId}:`);
  }

  clear(): void {
    this.store.clear();
  }
}
