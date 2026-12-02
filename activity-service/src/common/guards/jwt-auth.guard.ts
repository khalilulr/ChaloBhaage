import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { AppConfig } from '../config/app.config';
import { AppException } from '../errors/app.exception';

interface JwtPayload {
  sub: string;
  sub_type: 'guest' | 'user';
  premium: boolean;
  iat: number;
  exp: number;
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private jwks: ReturnType<typeof createRemoteJWKSet> | null = null;

  constructor(private readonly config: AppConfig) {}

  private getJwks(): ReturnType<typeof createRemoteJWKSet> {
    if (!this.jwks) {
      this.jwks = createRemoteJWKSet(new URL(this.config.identityJwksUrl), {
        cacheMaxAge: 15 * 60 * 1000, // 15 minutes
        cooldownDuration: this.config.jwksCooldownMs,
      });
    }
    return this.jwks;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { user: JwtPayload }>();
    const authHeader = request.headers['authorization'];

    if (!authHeader?.startsWith('Bearer ')) {
      throw AppException.unauthorized('Missing or invalid Authorization header.');
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw AppException.unauthorized('Missing bearer token.');
    }

    try {
      const { payload } = await jwtVerify<JwtPayload>(token, this.getJwks(), {
        algorithms: ['RS256'],
      });
      if (
        typeof payload.sub !== 'string' ||
        payload.sub.length === 0 ||
        (payload.sub_type !== 'guest' && payload.sub_type !== 'user')
      ) {
        throw AppException.unauthorized('Invalid token claims.');
      }
      request.user = payload;
      return true;
    } catch (err) {
      if (err instanceof AppException) {
        throw err;
      }
      // On unknown kid, jose automatically retries the JWKS endpoint once
      throw AppException.unauthorized('Invalid or expired access token.');
    }
  }
}
