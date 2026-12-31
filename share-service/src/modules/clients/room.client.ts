import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { UpstreamUnavailableError } from './activity.client';

export interface InternalRoomResultEntry {
  member_id: string;
  subject_id: string;
  subject_type: 'guest' | 'user';
  name?: string | null;
  rank: number | null;
  original_rank?: number | null;
  distance_m: number;
  finish_s: number | null;
  tied?: boolean;
  left_early?: boolean;
  finished?: boolean;
  activity_id?: string | null;
  activity_status?: string | null;
  verification_state?: string | null;
  avg_pace_s_per_km?: number | null;
  coins_awarded?: number | null;
  route_polyline?: string | null;
}

export interface InternalRoomResultsRecord {
  room_id: string;
  mode: 'timed' | 'distance';
  status?: string;
  target_value?: number;
  results_version?: number;
  podium_ids?: string[];
  title?: string | null;
  duration_s?: number | null;
  finished_at?: string | null;
  route_polyline?: string | null;
  results: InternalRoomResultEntry[];
}

@Injectable()
export class RoomClient {
  constructor(private readonly config: AppConfig) {}

  async getRoomResults(roomId: string): Promise<InternalRoomResultsRecord | null> {
    const url = `${this.config.roomUrl}/internal/rooms/${encodeURIComponent(roomId)}/results`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Internal-Token': this.config.internalApiToken,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
      });
    } catch (err) {
      throw new UpstreamUnavailableError(
        'room',
        `Room results lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    if (res.status === 404) {
      return null;
    }

    if (res.status === 409) {
      return {
        room_id: roomId,
        mode: 'distance',
        status: 'running',
        results: [],
      };
    }

    if (!res.ok) {
      throw new UpstreamUnavailableError('room', `Room results lookup returned HTTP ${res.status}`);
    }

    const body = (await res.json()) as
      { data?: InternalRoomResultsRecord } | InternalRoomResultsRecord;
    const unwrapped =
      body && typeof body === 'object' && 'data' in body && body.data !== undefined
        ? body.data
        : (body as InternalRoomResultsRecord);

    return unwrapped ?? null;
  }
}
