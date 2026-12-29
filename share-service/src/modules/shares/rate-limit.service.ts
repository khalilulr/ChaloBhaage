import { Injectable } from '@nestjs/common';

interface WindowBucket {
  timestamps: number[];
}

/**
 * Simple in-process sliding-window rate limiter keyed by user_id or IP.
 */
@Injectable()
export class ShareRateLimitService {
  private readonly buckets = new Map<string, WindowBucket>();

  consume(key: string, maxRequests: number, windowMs: number, nowMs = Date.now()): boolean {
    if (maxRequests <= 0) {
      return false;
    }
    const cutoff = nowMs - windowMs;
    const existing = this.buckets.get(key);
    const active = existing ? existing.timestamps.filter((t) => t > cutoff) : [];

    if (active.length >= maxRequests) {
      this.buckets.set(key, { timestamps: active });
      return false;
    }

    active.push(nowMs);
    this.buckets.set(key, { timestamps: active });

    if (this.buckets.size > 5000) {
      for (const [k, b] of this.buckets.entries()) {
        if (b.timestamps.every((t) => t <= cutoff)) {
          this.buckets.delete(k);
        }
      }
    }

    return true;
  }

  reset(): void {
    this.buckets.clear();
  }
}
