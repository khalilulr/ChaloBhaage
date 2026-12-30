import { LiveMode, SubjectType } from './types';

export const WS_MAX_FRAME_BYTES = 1024;
export const WS_MAX_MESSAGES_PER_SEC = 10;
export const WS_RATE_WINDOW_MS = 1000;

export const WS_CLOSE_UNAUTHENTICATED = 4401;
export const WS_CLOSE_FORBIDDEN = 4403;
export const WS_CLOSE_POLICY_VIOLATION = 1008;
export const WS_CLOSE_TOO_LARGE = 1009;

export type RoomWsChannel = 'main' | 'paths';

export interface ParsedRoomWsTarget {
  roomId: string;
  channel: RoomWsChannel;
  token: string | null;
}

export function parseRoomWsUrl(rawUrl: string): ParsedRoomWsTarget | null {
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const match = /^\/rooms\/([^/]+)(\/paths)?$/.exec(parsed.pathname);
    if (!match) {
      return null;
    }
    const roomId = decodeURIComponent(match[1]);
    if (!roomId) {
      return null;
    }
    const channel: RoomWsChannel = match[2] === '/paths' ? 'paths' : 'main';
    const token = parsed.searchParams.get('token');
    return {
      roomId,
      channel,
      token: token && token.trim().length > 0 ? token.trim() : null,
    };
  } catch {
    return null;
  }
}

export type PathsGateFailureCode = 'PRO_REQUIRED' | 'NOT_AVAILABLE';

export function canAccessPathsChannel(params: {
  subjectType: SubjectType;
  premium: boolean;
  liveMode: LiveMode | null;
  hasGuestMember: boolean;
}): { allowed: true } | { allowed: false; code: PathsGateFailureCode; reason: string } {
  if (params.subjectType !== 'user' || !params.premium) {
    return {
      allowed: false,
      code: 'PRO_REQUIRED',
      reason: 'Premium user account is required for the paths channel.',
    };
  }
  if (params.liveMode === 'results_only' || (params.liveMode === null && params.hasGuestMember)) {
    return {
      allowed: false,
      code: 'NOT_AVAILABLE',
      reason: 'Paths channel is unavailable in results_only rooms.',
    };
  }
  return { allowed: true };
}

/**
 * Uniformly downsamples a path sequence to at most `maxPoints` points while
 * preserving the first and last points for accurate route endpoints.
 */
export function downsamplePathPoints<T>(points: readonly T[], maxPoints: number): T[] {
  if (maxPoints <= 0) return [];
  if (points.length <= maxPoints) return [...points];
  if (maxPoints === 1) return [points[points.length - 1]];

  const out: T[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints - 1; i++) {
    out.push(points[Math.round(i * step)]);
  }
  out.push(points[points.length - 1]);
  return out;
}

export function isWsFrameOversized(byteLength: number, maxBytes = WS_MAX_FRAME_BYTES): boolean {
  return byteLength > maxBytes;
}

export function evaluateWsRateLimit(
  recentTimestampsMs: number[],
  nowMs: number,
  maxMessages = WS_MAX_MESSAGES_PER_SEC,
  windowMs = WS_RATE_WINDOW_MS,
): { allowed: boolean; updatedTimestamps: number[] } {
  const cutoff = nowMs - windowMs;
  const pruned = recentTimestampsMs.filter((ts) => ts > cutoff);
  pruned.push(nowMs);
  return {
    allowed: pruned.length <= maxMessages,
    updatedTimestamps: pruned,
  };
}

export function isMemberSilent(
  lastSeenMs: number,
  nowMs: number,
  disconnectHoldS: number,
): boolean {
  return nowMs - lastSeenMs >= disconnectHoldS * 1000;
}
