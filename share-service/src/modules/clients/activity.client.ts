import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';

export class UpstreamUnavailableError extends Error {
  constructor(
    public readonly service: 'activity' | 'room' | 'wallet',
    message: string,
    public readonly causeError?: unknown,
  ) {
    super(message);
    this.name = 'UpstreamUnavailableError';
  }
}

export interface InternalActivityRecord {
  id: string;
  owner_id: string;
  owner_type: string;
  type: string;
  status: string;
  started_at: string;
  ended_at?: string;
  duration_s: number;
  computed_distance_m?: number | null;
  distance_m?: number | null;
  reported_distance_m?: number | null;
  avg_pace_s_per_km?: number | null;
  coins_awarded?: number | null;
  route_polyline?: string | null;
  title?: string | null;
  deleted_at?: string | null;
}

@Injectable()
export class ActivityClient {
  constructor(private readonly config: AppConfig) {}

  async getActivity(activityId: string): Promise<InternalActivityRecord | null> {
    const url = `${this.config.activityUrl}/internal/activities/${encodeURIComponent(activityId)}`;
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
        'activity',
        `Activity lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    if (res.status === 404) {
      return null;
    }

    if (!res.ok) {
      throw new UpstreamUnavailableError('activity', `Activity lookup returned HTTP ${res.status}`);
    }

    const body = (await res.json()) as { data?: InternalActivityRecord } | InternalActivityRecord;
    const unwrapped =
      body && typeof body === 'object' && 'data' in body && body.data !== undefined
        ? body.data
        : (body as InternalActivityRecord);

    return unwrapped ?? null;
  }
}
