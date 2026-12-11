import { Logger } from '@nestjs/common';
import { importPKCS8, KeyLike, SignJWT } from 'jose';
import { FcmServiceAccount } from '../../common/config/app.config';
import { PushMessage, PushProvider, PushSendResult } from './push-provider.interface';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_REFRESH_SKEW_MS = 60_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_FCM_CODES = new Set(['QUOTA_EXCEEDED', 'INTERNAL', 'UNAVAILABLE']);

export interface FcmProviderOptions {
  fetchFn?: typeof fetch;
  nowMs?: () => number;
}

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
}

interface FcmErrorDetail {
  '@type'?: string;
  errorCode?: string;
  fieldViolations?: Array<{ field?: string; description?: string }>;
}

interface FcmErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: FcmErrorDetail[];
  };
}

class OAuthFatalError extends Error {}
class OAuthRetryableError extends Error {}

export class FcmPushProvider implements PushProvider {
  private readonly logger = new Logger(FcmPushProvider.name);
  private readonly fetchFn: typeof fetch;
  private readonly nowMs: () => number;

  private cachedKey: KeyLike | null = null;
  private cachedToken: CachedAccessToken | null = null;
  private pendingTokenRefresh: Promise<string> | null = null;

  constructor(
    private readonly serviceAccount: FcmServiceAccount,
    options: FcmProviderOptions = {},
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async send(message: PushMessage): Promise<PushSendResult> {
    if (!message.token || message.token.trim().length === 0) {
      return { status: 'invalid_token', error: 'Empty device token.' };
    }

    try {
      const accessToken = await this.getAccessToken(false);
      const firstAttempt = await this.sendWithToken(message, accessToken);
      if (firstAttempt.kind === 'unauthorized') {
        const refreshedToken = await this.getAccessToken(true);
        const retryAttempt = await this.sendWithToken(message, refreshedToken);
        if (retryAttempt.kind === 'unauthorized') {
          return { status: 'fatal_error', error: retryAttempt.error };
        }
        return retryAttempt.result;
      }
      return firstAttempt.result;
    } catch (err) {
      if (err instanceof OAuthFatalError) {
        return { status: 'fatal_error', error: err.message };
      }
      if (err instanceof OAuthRetryableError) {
        return { status: 'retryable_error', error: err.message };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { status: 'retryable_error', error: `FCM transport error: ${msg}` };
    }
  }

  private async getAccessToken(forceRefresh: boolean): Promise<string> {
    if (
      !forceRefresh &&
      this.cachedToken &&
      this.nowMs() < this.cachedToken.expiresAtMs - TOKEN_REFRESH_SKEW_MS
    ) {
      return this.cachedToken.accessToken;
    }

    if (forceRefresh) {
      this.cachedToken = null;
    }

    if (this.pendingTokenRefresh) {
      return this.pendingTokenRefresh;
    }

    this.pendingTokenRefresh = this.fetchAccessToken().finally(() => {
      this.pendingTokenRefresh = null;
    });
    return this.pendingTokenRefresh;
  }

  private async fetchAccessToken(): Promise<string> {
    const key = await this.getSigningKey();
    const nowSec = Math.floor(this.nowMs() / 1000);

    const assertion = await new SignJWT({ scope: FCM_SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(this.serviceAccount.client_email)
      .setSubject(this.serviceAccount.client_email)
      .setAudience(this.serviceAccount.token_uri)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 3600)
      .sign(key);

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });

    let res: Response;
    try {
      res = await this.fetchFn(this.serviceAccount.token_uri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new OAuthRetryableError(`OAuth token request failed: ${msg}`);
    }

    const rawText = await res.text();
    if (!res.ok) {
      if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
        throw new OAuthRetryableError(`OAuth token endpoint returned ${res.status}: ${rawText}`);
      }
      throw new OAuthFatalError(
        `OAuth token endpoint rejected assertion (${res.status}): ${rawText}`,
      );
    }

    let parsed: { access_token?: unknown; expires_in?: unknown };
    try {
      parsed = JSON.parse(rawText) as { access_token?: unknown; expires_in?: unknown };
    } catch {
      throw new OAuthRetryableError('OAuth token endpoint returned invalid JSON.');
    }

    if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) {
      throw new OAuthFatalError('OAuth token response missing access_token.');
    }

    const expiresInSec =
      typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3600;
    this.cachedToken = {
      accessToken: parsed.access_token,
      expiresAtMs: this.nowMs() + expiresInSec * 1000,
    };

    return this.cachedToken.accessToken;
  }

  private async getSigningKey(): Promise<KeyLike> {
    if (this.cachedKey) {
      return this.cachedKey;
    }
    try {
      this.cachedKey = await importPKCS8(this.serviceAccount.private_key, 'RS256');
      return this.cachedKey;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new OAuthFatalError(`Invalid FCM service account private_key: ${msg}`);
    }
  }

  private async sendWithToken(
    message: PushMessage,
    accessToken: string,
  ): Promise<{ kind: 'done'; result: PushSendResult } | { kind: 'unauthorized'; error: string }> {
    const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(
      this.serviceAccount.project_id,
    )}/messages:send`;

    const fcmPayload: {
      message: {
        token: string;
        notification: { title: string; body: string };
        data?: Record<string, string>;
      };
    } = {
      message: {
        token: message.token,
        notification: {
          title: message.title,
          body: message.body,
        },
        ...(message.data && Object.keys(message.data).length > 0 ? { data: message.data } : {}),
      },
    };

    const res = await this.fetchFn(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(fcmPayload),
    });

    const rawText = await res.text();
    if (res.ok) {
      let parsed: { name?: unknown } = {};
      try {
        parsed = rawText ? (JSON.parse(rawText) as { name?: unknown }) : {};
      } catch {
        parsed = {};
      }
      const messageId =
        typeof parsed.name === 'string' && parsed.name.length > 0 ? parsed.name : 'fcm_sent';
      return { kind: 'done', result: { status: 'sent', messageId } };
    }

    if (res.status === 401) {
      return { kind: 'unauthorized', error: `FCM HTTP 401: ${rawText}` };
    }

    return {
      kind: 'done',
      result: classifyFcmHttpError(res.status, rawText, res.headers.get('retry-after')),
    };
  }
}

export function classifyFcmHttpError(
  status: number,
  rawBody: string,
  retryAfterHeader: string | null,
): PushSendResult {
  let parsed: FcmErrorBody | null = null;
  try {
    parsed = rawBody ? (JSON.parse(rawBody) as FcmErrorBody) : null;
  } catch {
    parsed = null;
  }

  const errObj = parsed?.error;
  const errStatus = errObj?.status ?? '';
  const errMessage = errObj?.message ?? (rawBody || `FCM HTTP ${status}`);
  const details = Array.isArray(errObj?.details) ? errObj.details : [];
  const fcmCodes = details
    .map((d) => d.errorCode)
    .filter((c): c is string => typeof c === 'string' && c.length > 0);

  const codePrefix = fcmCodes[0] ?? (errStatus || String(status));

  if (
    status === 404 ||
    errStatus === 'NOT_FOUND' ||
    fcmCodes.includes('UNREGISTERED') ||
    fcmCodes.includes('SENDER_ID_MISMATCH')
  ) {
    return {
      status: 'invalid_token',
      error: `${codePrefix}: ${errMessage}`,
    };
  }

  if (status === 400 || errStatus === 'INVALID_ARGUMENT') {
    const tokenFieldViolation = details.some((d) =>
      d.fieldViolations?.some((fv) => fv.field === 'message.token' || fv.field === 'token'),
    );
    const mentionsRegistrationToken = /registration token|fcm token|not a valid.*token/i.test(
      errMessage,
    );

    if (tokenFieldViolation || mentionsRegistrationToken) {
      return {
        status: 'invalid_token',
        error: `INVALID_ARGUMENT: ${errMessage}`,
      };
    }

    return {
      status: 'fatal_error',
      error: `INVALID_ARGUMENT: ${errMessage}`,
    };
  }

  if (RETRYABLE_HTTP_STATUSES.has(status) || fcmCodes.some((c) => RETRYABLE_FCM_CODES.has(c))) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
    return {
      status: 'retryable_error',
      error: `${codePrefix}: ${errMessage}`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  return {
    status: 'fatal_error',
    error: `${codePrefix}: ${errMessage}`,
  };
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  return undefined;
}
