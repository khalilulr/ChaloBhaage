import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { importPKCS8, SignJWT } from 'jose';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { GOOGLE_HTTP_CLIENT, GoogleHttpClient } from './google-http.client';

export const GOOGLE_ACCESS_TOKEN_PROVIDER = Symbol('GOOGLE_ACCESS_TOKEN_PROVIDER');

export interface GoogleAccessTokenProvider {
  getAccessToken(): Promise<string>;
}

interface ServiceAccountCredentials {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const TOKEN_TIMEOUT_MS = 5000;
const REFRESH_BUFFER_MS = 60_000;

@Injectable()
export class ServiceAccountTokenProvider implements GoogleAccessTokenProvider {
  private readonly logger = new Logger(ServiceAccountTokenProvider.name);
  private cachedToken: string | null = null;
  private expiresAtMs = 0;

  constructor(
    private readonly config: AppConfig,
    @Inject(GOOGLE_HTTP_CLIENT) private readonly httpClient: GoogleHttpClient,
  ) {}

  async getAccessToken(): Promise<string> {
    const nowMs = Date.now();
    if (this.cachedToken && nowMs < this.expiresAtMs - REFRESH_BUFFER_MS) {
      return this.cachedToken;
    }

    const creds = this.parseCredentials();
    const tokenUri = creds.token_uri?.trim() || DEFAULT_TOKEN_URI;

    const privateKey = await importPKCS8(creds.private_key, 'RS256');
    const assertion = await new SignJWT({ scope: ANDROID_PUBLISHER_SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(creds.client_email)
      .setSubject(creds.client_email)
      .setAudience(tokenUri)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);

    const formBody = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString();

    const response = await this.httpClient.request({
      method: 'POST',
      url: tokenUri,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody,
      timeoutMs: TOKEN_TIMEOUT_MS,
    });

    if (response.status < 200 || response.status >= 300) {
      this.logger.warn(
        { status: response.status },
        'Failed to obtain Google OAuth access token for service account',
      );
      throw new AppException(
        ErrorCode.INTERNAL,
        'Failed to authenticate with Google Play.',
        null,
        HttpStatus.BAD_GATEWAY,
      );
    }

    let parsed: { access_token?: unknown; expires_in?: unknown };
    try {
      parsed = JSON.parse(response.body) as { access_token?: unknown; expires_in?: unknown };
    } catch {
      throw new AppException(
        ErrorCode.INTERNAL,
        'Invalid Google OAuth token response.',
        null,
        HttpStatus.BAD_GATEWAY,
      );
    }

    if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) {
      throw new AppException(
        ErrorCode.INTERNAL,
        'Missing access_token in Google OAuth response.',
        null,
        HttpStatus.BAD_GATEWAY,
      );
    }

    const expiresInSec =
      typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3600;
    this.cachedToken = parsed.access_token;
    this.expiresAtMs = nowMs + expiresInSec * 1000;
    return this.cachedToken;
  }

  private parseCredentials(): ServiceAccountCredentials {
    const raw = this.config.googlePlayServiceAccountJson;
    if (!raw) {
      throw new AppException(
        ErrorCode.INTERNAL,
        'Google Play service account credentials are not configured.',
        null,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AppException(
        ErrorCode.INTERNAL,
        'Invalid Google Play service account JSON configuration.',
        null,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    const obj = parsed as Partial<ServiceAccountCredentials>;
    if (
      !obj ||
      typeof obj.client_email !== 'string' ||
      obj.client_email.trim().length === 0 ||
      typeof obj.private_key !== 'string' ||
      obj.private_key.trim().length === 0
    ) {
      throw new AppException(
        ErrorCode.INTERNAL,
        'Google Play service account JSON must include client_email and private_key.',
        null,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    return {
      client_email: obj.client_email,
      private_key: obj.private_key,
      token_uri: typeof obj.token_uri === 'string' ? obj.token_uri : undefined,
    };
  }
}
