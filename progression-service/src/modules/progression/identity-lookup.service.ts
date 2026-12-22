import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';

export interface PublicIdentityProfile {
  id: string;
  displayName: string;
  avatarUrl: string | null;
  premium: boolean;
  consentAreaRanks: boolean;
}

interface LookupEnvelope {
  data?: {
    users?: Array<{
      id?: unknown;
      display_name?: unknown;
      avatar_url?: unknown;
      premium?: unknown;
      consent_area_ranks?: unknown;
    }>;
  };
  users?: Array<{
    id?: unknown;
    display_name?: unknown;
    avatar_url?: unknown;
    premium?: unknown;
    consent_area_ranks?: unknown;
  }>;
}

@Injectable()
export class IdentityLookupService {
  private readonly logger = new Logger(IdentityLookupService.name);

  constructor(private readonly config: AppConfig) {}

  async lookupUsers(userIds: string[]): Promise<Map<string, PublicIdentityProfile>> {
    const out = new Map<string, PublicIdentityProfile>();
    const uniqueIds = [...new Set(userIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      return out;
    }

    const baseUrl = this.config.identityUrl;
    if (
      !baseUrl ||
      (process.env['NODE_ENV'] === 'test' && !process.env['ENABLE_IDENTITY_LOOKUP_IN_TEST'])
    ) {
      return out;
    }

    try {
      const res = await fetch(`${baseUrl}/internal/users/lookup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': this.config.identityInternalToken,
        },
        body: JSON.stringify({ ids: uniqueIds }),
        signal: AbortSignal.timeout(Math.min(this.config.httpClientTimeoutMs, 2000)),
      });
      if (!res.ok) {
        return out;
      }

      const body = (await res.json()) as LookupEnvelope;
      const users = body.data?.users ?? body.users ?? [];
      for (const u of users) {
        if (typeof u.id === 'string' && typeof u.display_name === 'string') {
          out.set(u.id, {
            id: u.id,
            displayName: u.display_name,
            avatarUrl: typeof u.avatar_url === 'string' ? u.avatar_url : null,
            premium: Boolean(u.premium),
            consentAreaRanks: Boolean(u.consent_area_ranks),
          });
        }
      }
    } catch (err) {
      this.logger.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Identity profile lookup skipped/failed; using cached user_area display data',
      );
    }

    return out;
  }

  async syncAreaConsent(userId: string, enabled: boolean): Promise<void> {
    const baseUrl = this.config.identityUrl;
    if (
      !baseUrl ||
      (process.env['NODE_ENV'] === 'test' && !process.env['ENABLE_IDENTITY_LOOKUP_IN_TEST'])
    ) {
      return;
    }

    try {
      await fetch(`${baseUrl}/internal/users/${encodeURIComponent(userId)}/area-consent`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': this.config.identityInternalToken,
        },
        body: JSON.stringify({ consent_area_ranks: enabled }),
        signal: AbortSignal.timeout(Math.min(this.config.httpClientTimeoutMs, 2000)),
      });
    } catch (err) {
      this.logger.debug(
        { userId, err: err instanceof Error ? err.message : String(err) },
        'Identity area consent sync skipped/failed',
      );
    }
  }
}
