import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';

export interface RoomRaceWindow {
  room_id: string;
  mode: 'timed' | 'distance';
  target_value: number;
  status: string;
  go_at: Date | null;
  end_at: Date | null;
}

@Injectable()
export class RoomWindowClient {
  private readonly logger = new Logger(RoomWindowClient.name);

  constructor(private readonly config: AppConfig) {}

  async fetchRaceWindow(roomId: string): Promise<RoomRaceWindow | null> {
    const baseUrl = this.config.roomUrl;
    if (!baseUrl) {
      return null;
    }

    const url = `${baseUrl}/internal/rooms/${encodeURIComponent(roomId)}/window`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Internal-Token': this.config.roomInternalToken,
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      this.logger.warn(
        { room_id: roomId, err: err instanceof Error ? err.message : String(err) },
        'Failed fetching race window from room-service',
      );
      return null;
    }

    if (!res.ok) {
      return null;
    }

    try {
      const json = (await res.json()) as { data?: Record<string, unknown> } & Record<
        string,
        unknown
      >;
      const data =
        json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : json;
      const goAtStr = typeof data.go_at === 'string' ? data.go_at : null;
      const endAtStr = typeof data.end_at === 'string' ? data.end_at : null;
      return {
        room_id: typeof data.room_id === 'string' ? data.room_id : roomId,
        mode: data.mode === 'timed' ? 'timed' : 'distance',
        target_value: typeof data.target_value === 'number' ? data.target_value : 0,
        status: typeof data.status === 'string' ? data.status : 'live',
        go_at: goAtStr ? new Date(goAtStr) : null,
        end_at: endAtStr ? new Date(endAtStr) : null,
      };
    } catch {
      return null;
    }
  }
}
