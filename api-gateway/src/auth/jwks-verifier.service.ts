import { Injectable } from '@nestjs/common';
import {
  decodeProtectedHeader,
  importJWK,
  JWK,
  jwtVerify,
  KeyLike,
} from 'jose';
import { AppException } from '../common/errors/app.exception';
import { AppConfig } from '../config/app.config';

export interface VerifiedUser {
  sub: string;
  sub_type: 'guest' | 'user';
  premium: boolean;
}

interface CachedKey {
  key: KeyLike | Uint8Array;
  expiresAt: number;
}

@Injectable()
export class JwksVerifierService {
  private readonly keyCache = new Map<string, CachedKey>();
  private readonly negativeKidCache = new Map<string, number>();
  private inFlightRefresh: Promise<void> | null = null;

  constructor(private readonly config: AppConfig) {}

  async verifyBearerHeader(
    authHeader: string | undefined,
  ): Promise<VerifiedUser | null> {
    if (!authHeader) {
      return null;
    }
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match) {
      throw AppException.unauthorized('Invalid Authorization header format.');
    }
    return this.verifyToken(match[1]);
  }

  async verifyToken(token: string): Promise<VerifiedUser> {
    if (!token || token.trim().length === 0) {
      throw AppException.unauthorized('Missing access token.');
    }

    let header: { alg?: string; kid?: string };
    try {
      header = decodeProtectedHeader(token);
    } catch {
      throw AppException.unauthorized('Malformed JWT header.');
    }

    if (header.alg !== 'RS256') {
      throw AppException.unauthorized('Unsupported JWT algorithm.');
    }

    const kid = header.kid;
    const key = await this.resolveKey(kid);

    try {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ['RS256'],
      });

      const sub = payload.sub;
      const subType = payload['sub_type'];
      if (
        typeof sub !== 'string' ||
        sub.length === 0 ||
        (subType !== 'guest' && subType !== 'user')
      ) {
        throw AppException.unauthorized('Invalid token claims.');
      }

      return {
        sub,
        sub_type: subType,
        premium: Boolean(payload['premium']),
      };
    } catch (err) {
      if (err instanceof AppException) {
        throw err;
      }
      throw AppException.unauthorized('Invalid or expired access token.');
    }
  }

  async checkReachable(
    timeoutMs = 2_000,
  ): Promise<{ ok: boolean; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(this.config.identityJwksUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          error: `JWKS endpoint returned HTTP ${res.status}`,
        };
      }
      const json = (await res.json()) as { keys?: unknown };
      if (!json || !Array.isArray(json.keys)) {
        return { ok: false, error: 'JWKS response missing keys array' };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveKey(
    kid: string | undefined,
  ): Promise<KeyLike | Uint8Array> {
    const cacheKey = kid ?? '__default__';
    const now = Date.now();

    const cached = this.keyCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.key;
    }

    const negativeUntil = this.negativeKidCache.get(cacheKey);
    if (negativeUntil && negativeUntil > now) {
      throw AppException.unauthorized('Unknown signing key.');
    }

    await this.refreshJwks();

    const refreshed = this.keyCache.get(cacheKey);
    if (refreshed && refreshed.expiresAt > Date.now()) {
      return refreshed.key;
    }

    this.negativeKidCache.set(
      cacheKey,
      Date.now() + this.config.jwksCooldownMs,
    );
    throw AppException.unauthorized('Unknown signing key.');
  }

  private async refreshJwks(): Promise<void> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    this.inFlightRefresh = this.fetchAndCacheJwks().finally(() => {
      this.inFlightRefresh = null;
    });

    return this.inFlightRefresh;
  }

  private async fetchAndCacheJwks(): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    let body: { keys?: JWK[] };
    try {
      const res = await fetch(this.config.identityJwksUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        throw AppException.unauthorized('Unable to fetch JWKS.');
      }
      body = (await res.json()) as { keys?: JWK[] };
    } catch (err) {
      if (err instanceof AppException) {
        throw err;
      }
      throw AppException.unauthorized('JWKS endpoint unreachable.');
    } finally {
      clearTimeout(timer);
    }

    if (!body || !Array.isArray(body.keys)) {
      throw AppException.unauthorized('Invalid JWKS payload.');
    }

    const expiresAt = Date.now() + this.config.jwksCacheMaxAgeMs;
    const newEntries = new Map<string, CachedKey>();

    for (const jwk of body.keys) {
      if (jwk.alg && jwk.alg !== 'RS256') {
        continue;
      }
      if (jwk.kty !== 'RSA') {
        continue;
      }
      try {
        const key = await importJWK({ ...jwk, alg: 'RS256' }, 'RS256');
        const cacheKey = jwk.kid ?? '__default__';
        newEntries.set(cacheKey, { key, expiresAt });
        this.negativeKidCache.delete(cacheKey);
      } catch {
        // Ignore malformed individual JWK entries
      }
    }

    for (const [k, v] of newEntries.entries()) {
      this.keyCache.set(k, v);
    }
  }
}
