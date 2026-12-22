import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';

export interface GuestAccountResult {
  guestId: string;
  accessToken: string;
}

interface IdentityGuestResponseBody {
  data?: {
    guest_id?: unknown;
    access_token?: unknown;
  };
  guest_id?: unknown;
  access_token?: unknown;
}

interface IdentityPublicUserResponse {
  data?: {
    user?: {
      display_name?: unknown;
      displayName?: unknown;
      name?: unknown;
    } | null;
  };
  user?: {
    display_name?: unknown;
    displayName?: unknown;
    name?: unknown;
  } | null;
}

@Injectable()
export class IdentityClientService {
  private readonly logger = new Logger(IdentityClientService.name);

  constructor(private readonly config: AppConfig) {}

  async createGuest(deviceId: string): Promise<GuestAccountResult> {
    const url = `${this.config.identityUrl}/v1/guests`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: deviceId }),
        signal: AbortSignal.timeout(this.config.identityTimeoutMs),
      });
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Identity guest creation request failed',
      );
      throw AppException.identityUnavailable();
    }

    if (!res.ok) {
      this.logger.warn({ status: res.status }, 'Identity guest endpoint returned error status');
      throw AppException.identityUnavailable();
    }

    const body = (await res.json()) as IdentityGuestResponseBody;
    const payload = body.data ?? body;
    const guestId = payload.guest_id;
    const accessToken = payload.access_token;

    if (
      typeof guestId !== 'string' ||
      typeof accessToken !== 'string' ||
      !guestId ||
      !accessToken
    ) {
      throw AppException.identityUnavailable(
        'Identity guest response missing guest_id or access_token.',
      );
    }

    return { guestId, accessToken };
  }

  async getUserDisplayName(userId: string): Promise<string | null> {
    const url = `${this.config.identityUrl}/internal/users/${encodeURIComponent(userId)}`;
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          'x-internal-token': this.config.internalApiToken,
        },
        signal: AbortSignal.timeout(this.config.identityTimeoutMs),
      });
      if (!res.ok) {
        return null;
      }
      const body = (await res.json()) as IdentityPublicUserResponse;
      const user = body.data?.user ?? body.user;
      if (!user) return null;
      const candidate = user.display_name ?? user.displayName ?? user.name;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
      return null;
    } catch {
      return null;
    }
  }
}
