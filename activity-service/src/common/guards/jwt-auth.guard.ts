import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { AppConfig } from '../config/app.config';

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
        cooldownDuration: 30_000,     // retry cooldown 30 s
      });
    }
    return this.jwks;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { user: JwtPayload }>();
    const authHeader = request.headers['authorization'];

    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing or invalid Authorization header.');
    }

    const token = authHeader.slice(7);

    try {
      const { payload } = await jwtVerify<JwtPayload>(token, this.getJwks(), {
        algorithms: ['RS256'],
      });
      request.user = payload;
      return true;
    } catch {
      // On unknown kid, jose automatically retries the JWKS endpoint once
      throw new UnauthorizedException('Invalid or expired access token.');
    }
  }
}
