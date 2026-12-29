import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';

export interface SaveRoomPartialParams {
  owner_id: string;
  owner_type: 'guest' | 'user';
  client_run_id: string;
  room_id: string;
  activity_type?: 'run' | 'walk';
  started_at: string;
  ended_at: string;
  duration_s: number;
  distance_m: number;
  track?: Array<{ lat: number; lng: number; t: number }>;
}

export interface SavedRoomPartialResult {
  activity_id: string;
  status: string;
  distance_m: number;
  duration_s: number;
}

export interface InternalActivityStatusResult {
  id: string;
  status: string;
  room_id: string | null;
}

@Injectable()
export class ActivityClientService {
  private readonly logger = new Logger(ActivityClientService.name);

  constructor(private readonly config: AppConfig) {}

  async saveRoomPartial(params: SaveRoomPartialParams): Promise<SavedRoomPartialResult | null> {
    const baseUrl = this.config.activityUrl;
    if (!baseUrl) {
      return null;
    }

    const url = `${baseUrl}/internal/activities/room-partial`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': this.config.activityToken,
        },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(this.config.identityTimeoutMs),
      });
    } catch (err) {
      this.logger.warn(
        {
          room_id: params.room_id,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed saving partial room activity in activity-service',
      );
      return null;
    }

    if (!res.ok) {
      this.logger.warn(
        { room_id: params.room_id, status: res.status },
        'activity-service /internal/activities/room-partial returned non-OK status',
      );
      return null;
    }

    try {
      const json = (await res.json()) as {
        data?: SavedRoomPartialResult;
      } & Partial<SavedRoomPartialResult>;
      const data = json.data ?? json;
      if (typeof data.activity_id === 'string' && data.activity_id.length > 0) {
        return {
          activity_id: data.activity_id,
          status: typeof data.status === 'string' ? data.status : 'left',
          distance_m: typeof data.distance_m === 'number' ? data.distance_m : params.distance_m,
          duration_s: typeof data.duration_s === 'number' ? data.duration_s : params.duration_s,
        };
      }
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed parsing response from activity-service room-partial',
      );
    }
    return null;
  }

  async getActivityStatus(activityId: string): Promise<InternalActivityStatusResult | null> {
    const baseUrl = this.config.activityUrl;
    if (!baseUrl) {
      return null;
    }

    const url = `${baseUrl}/internal/activities/${encodeURIComponent(activityId)}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Internal-Token': this.config.activityToken,
        },
        signal: AbortSignal.timeout(this.config.identityTimeoutMs),
      });
    } catch (err) {
      this.logger.warn(
        { activity_id: activityId, err: err instanceof Error ? err.message : String(err) },
        'Failed fetching activity status from activity-service',
      );
      return null;
    }

    if (!res.ok) {
      return null;
    }

    try {
      const json = (await res.json()) as {
        data?: { id?: unknown; status?: unknown; room_id?: unknown };
        id?: unknown;
        status?: unknown;
        room_id?: unknown;
      };
      const data = json.data ?? json;
      if (typeof data.status === 'string') {
        return {
          id: typeof data.id === 'string' ? data.id : activityId,
          status: data.status,
          room_id: typeof data.room_id === 'string' ? data.room_id : null,
        };
      }
    } catch (err) {
      this.logger.warn(
        { activity_id: activityId, err: err instanceof Error ? err.message : String(err) },
        'Failed parsing activity-service detail response',
      );
    }
    return null;
  }
}
