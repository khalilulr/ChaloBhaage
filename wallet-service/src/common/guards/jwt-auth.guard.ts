import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { AppConfig } from '../config/app.config';
import { RequestSubject } from '../decorators/current-subject.decorator';
import { AppException } from '../errors/app.exception';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly config: AppConfig) {
    this.jwks = createRemoteJWKSet(new URL(this.config.identityJwksUrl), {
      cooldownDuration: this.config.jwksCooldownMs,
    });
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      subject?: RequestSubject;
    }>();

    const rawAuth = req.headers.authorization;
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw AppException.unauthenticated('Missing Bearer token.');
    }

    const token = authHeader.slice(7).trim();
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

      req.subject = {
        sub: payload.sub,
        sub_type: payload.sub_type,
        premium: Boolean(payload.premium),
      };
      return true;
    } catch (err) {
      if (err instanceof AppException) throw err;
      throw AppException.unauthenticated('Invalid or expired JWT.');
    }
  }
}
