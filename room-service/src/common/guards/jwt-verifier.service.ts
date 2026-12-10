import { Injectable } from '@nestjs/common';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { AppConfig } from '../config/app.config';
import { RequestSubject } from '../decorators/current-subject.decorator';
import { AppException } from '../errors/app.exception';

@Injectable()
export class JwtVerifierService {
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly config: AppConfig) {
    this.jwks = createRemoteJWKSet(new URL(this.config.identityJwksUrl), {
      cooldownDuration: this.config.jwksCooldownMs,
    });
  }

  async verifyToken(token: string): Promise<RequestSubject> {
    if (!token) {
      throw AppException.unauthenticated('Empty Bearer token.');
    }

    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        algorithms: ['RS256'],
      });
      if (
        typeof payload.sub !== 'string' ||
        (payload.sub_type !== 'guest' && payload.sub_type !== 'user')
      ) {
        throw AppException.unauthenticated('Invalid token claims.');
      }

      return {
        sub: payload.sub,
        sub_type: payload.sub_type,
        premium: Boolean(payload.premium),
      };
    } catch (err) {
      if (err instanceof AppException) throw err;
      throw AppException.unauthenticated('Invalid or expired JWT.');
    }
  }

  extractBearerToken(rawAuth: string | string[] | undefined): string | null {
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (!authHeader) {
      return null;
    }
    if (!authHeader.startsWith('Bearer ')) {
      throw AppException.unauthenticated('Invalid Authorization header format.');
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      throw AppException.unauthenticated('Empty Bearer token.');
    }
    return token;
  }
}
