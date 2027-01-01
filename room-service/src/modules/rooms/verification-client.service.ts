import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';

export interface ActivityVerdictLookupResult {
  activity_id: string;
  verdict: string;
  review_state: string;
  final_outcome: string | null;
  appeal_id: string | null;
  appeal_status: string | null;
  can_appeal: boolean;
}

export type FetchVerdictOutcome =
  | { kind: 'found'; verdict: ActivityVerdictLookupResult }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

@Injectable()
export class VerificationClientService {
  private readonly logger = new Logger(VerificationClientService.name);

  constructor(private readonly config: AppConfig) {}

  async fetchActivityVerdict(activityId: string): Promise<FetchVerdictOutcome> {
    const baseUrl = this.config.verificationUrl;
    if (!baseUrl) {
      return { kind: 'unavailable' };
    }

    const url = `${baseUrl}/internal/activities/${encodeURIComponent(activityId)}/verdict`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Internal-Token': this.config.verificationToken,
        },
        signal: AbortSignal.timeout(this.config.identityTimeoutMs),
      });
    } catch (err) {
      this.logger.warn(
        { activity_id: activityId, err: err instanceof Error ? err.message : String(err) },
        'Failed fetching verdict from verification-service',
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
        data?: Partial<ActivityVerdictLookupResult>;
      } & Partial<ActivityVerdictLookupResult>;
      const data = json.data ?? json;
      if (typeof data.verdict === 'string' && typeof data.can_appeal === 'boolean') {
        return {
          kind: 'found',
          verdict: {
            activity_id: typeof data.activity_id === 'string' ? data.activity_id : activityId,
            verdict: data.verdict,
            review_state: typeof data.review_state === 'string' ? data.review_state : 'none',
            final_outcome: typeof data.final_outcome === 'string' ? data.final_outcome : null,
            appeal_id: typeof data.appeal_id === 'string' ? data.appeal_id : null,
            appeal_status: typeof data.appeal_status === 'string' ? data.appeal_status : null,
            can_appeal: data.can_appeal,
          },
        };
      }
    } catch (err) {
      this.logger.warn(
        { activity_id: activityId, err: err instanceof Error ? err.message : String(err) },
        'Failed parsing verification-service verdict response',
      );
    }

    return { kind: 'unavailable' };
  }
}
