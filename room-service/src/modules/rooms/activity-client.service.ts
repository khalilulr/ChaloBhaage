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

export type SaveRoomPartialOutcome =
  | { ok: true; data: SavedRoomPartialResult }
  | { ok: false; code: string; message: string; retryable: boolean; status?: number };

export interface InternalActivityStatusResult {
  id: string;
  status: string;
  room_id: string | null;
  computed_distance_m?: number | null;
  duration_s?: number | null;
  started_at?: string | null;
  ended_at?: string | null;
  deleted_at?: string | null;
}

export type FetchActivityStatusOutcome =
  | { kind: 'found'; activity: InternalActivityStatusResult }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

@Injectable()
export class ActivityClientService {
  private readonly logger = new Logger(ActivityClientService.name);

  constructor(private readonly config: AppConfig) {}

  async saveRoomPartialWithResult(params: SaveRoomPartialParams): Promise<SaveRoomPartialOutcome> {
    const baseUrl = this.config.activityUrl;
    if (!baseUrl) {
      return {
        ok: false,
        code: 'PARTIAL_SAVE_UNAVAILABLE',
        message: 'Activity service URL is not configured.',
        retryable: false,
      };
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
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        {
          room_id: params.room_id,
          err: msg,
        },
        'Failed saving partial room activity in activity-service',
      );
      return {
        ok: false,
        code: 'PARTIAL_SAVE_UNAVAILABLE',
        message: `Activity service request failed: ${msg}`,
        retryable: true,
      };
    }

    let rawJson: Record<string, unknown> | null = null;
    try {
      rawJson = (await res.json()) as Record<string, unknown>;
    } catch {
      rawJson = null;
    }

    if (!res.ok) {
      const upstreamErr =
        rawJson && typeof rawJson['error'] === 'object' && rawJson['error'] !== null
          ? (rawJson['error'] as Record<string, unknown>)
          : null;
      const upstreamCode =
        typeof upstreamErr?.['code'] === 'string' ? upstreamErr['code'] : 'PARTIAL_SAVE_FAILED';
      const upstreamMsg =
        typeof upstreamErr?.['message'] === 'string'
          ? upstreamErr['message']
          : `activity-service returned HTTP ${res.status}`;
      this.logger.warn(
        { room_id: params.room_id, status: res.status, code: upstreamCode },
        'activity-service /internal/activities/room-partial returned non-OK status',
      );
      return {
        ok: false,
        code: upstreamCode,
        message: upstreamMsg,
        status: res.status,
        retryable: res.status >= 500 || res.status === 429 || res.status === 408,
      };
    }

    const data =
      rawJson && typeof rawJson['data'] === 'object' && rawJson['data'] !== null
        ? (rawJson['data'] as Partial<SavedRoomPartialResult>)
        : ((rawJson ?? {}) as Partial<SavedRoomPartialResult>);

    if (typeof data.activity_id === 'string' && data.activity_id.length > 0) {
      return {
        ok: true,
        data: {
          activity_id: data.activity_id,
          status: typeof data.status === 'string' ? data.status : 'left',
          distance_m: typeof data.distance_m === 'number' ? data.distance_m : params.distance_m,
          duration_s: typeof data.duration_s === 'number' ? data.duration_s : params.duration_s,
        },
      };
    }

    this.logger.warn(
      { room_id: params.room_id },
      'Failed parsing response from activity-service room-partial',
    );
    return {
      ok: false,
      code: 'PARTIAL_SAVE_INVALID_RESPONSE',
      message: 'Activity service returned an invalid partial-save response.',
      retryable: true,
    };
  }

  async saveRoomPartial(params: SaveRoomPartialParams): Promise<SavedRoomPartialResult | null> {
    const outcome = await this.saveRoomPartialWithResult(params);
    return outcome.ok ? outcome.data : null;
  }

  async getActivityStatus(activityId: string): Promise<InternalActivityStatusResult | null> {
    const res = await this.fetchActivityStatus(activityId);
    return res.kind === 'found' ? res.activity : null;
  }

  async fetchActivityStatus(activityId: string): Promise<FetchActivityStatusOutcome> {
    const baseUrl = this.config.activityUrl;
    if (!baseUrl) {
      return { kind: 'unavailable' };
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
      return { kind: 'unavailable' };
    }

    if (res.status === 404) {
      return { kind: 'not_found' };
    }

    if (!res.ok) {
      return { kind: 'unavailable' };
    }

    try {
      const json = (await res.json()) as {
        data?: {
          id?: unknown;
          status?: unknown;
          room_id?: unknown;
          computed_distance_m?: unknown;
          duration_s?: unknown;
          started_at?: unknown;
          ended_at?: unknown;
          deleted_at?: unknown;
        };
        id?: unknown;
        status?: unknown;
        room_id?: unknown;
        computed_distance_m?: unknown;
        duration_s?: unknown;
        started_at?: unknown;
        ended_at?: unknown;
        deleted_at?: unknown;
      };
      const data = json.data ?? json;
      if (typeof data.deleted_at === 'string' && data.deleted_at.length > 0) {
        return { kind: 'not_found' };
      }
      if (typeof data.status === 'string') {
        return {
          kind: 'found',
          activity: {
            id: typeof data.id === 'string' ? data.id : activityId,
            status: data.status,
            room_id: typeof data.room_id === 'string' ? data.room_id : null,
            computed_distance_m:
              typeof data.computed_distance_m === 'number' ? data.computed_distance_m : null,
            duration_s: typeof data.duration_s === 'number' ? data.duration_s : null,
            started_at: typeof data.started_at === 'string' ? data.started_at : null,
            ended_at: typeof data.ended_at === 'string' ? data.ended_at : null,
            deleted_at: null,
          },
        };
      }
    } catch (err) {
      this.logger.warn(
        { activity_id: activityId, err: err instanceof Error ? err.message : String(err) },
        'Failed parsing activity-service detail response',
      );
    }
    return { kind: 'unavailable' };
  }
}
