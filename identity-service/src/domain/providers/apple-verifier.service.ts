import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jose from 'jose';
import { ProviderTokenPayload, ProviderVerifier } from './provider-verifier.interface';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

@Injectable()
export class AppleVerifierService implements ProviderVerifier {
  private readonly logger = new Logger(AppleVerifierService.name);
  private readonly clientIds: string[];
  private jwks: ReturnType<typeof jose.createRemoteJWKSet>;

  constructor(private readonly config: ConfigService) {
    this.clientIds = this.config.get<string[]>('app.apple.clientIds', []);
    this.jwks = jose.createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));
  }

  async verify(idToken: string): Promise<ProviderTokenPayload> {
    if (!idToken) {
      throw new AppException(ErrorCode.INVALID_ID_TOKEN, 'Missing Apple ID token');
    }

    try {
      const { payload, protectedHeader } = await jose.jwtVerify(idToken, this.jwks, {
        issuer: 'https://appleid.apple.com',
        audience: this.clientIds.length > 0 ? this.clientIds : undefined,
        algorithms: ['RS256'],
      });

      if (protectedHeader.alg !== 'RS256') {
        throw new AppException(ErrorCode.INVALID_ID_TOKEN, 'Apple token must use RS256 algorithm');
      }

      if (!payload.sub) {
        throw new AppException(ErrorCode.INVALID_ID_TOKEN, 'Missing sub claim in Apple token');
      }

      const email = typeof payload['email'] === 'string' ? payload['email'].toLowerCase() : null;
      const emailVerified =
        payload['email_verified'] === true || payload['email_verified'] === 'true';

      return {
        providerSub: payload.sub,
        email,
        emailVerified,
        displayName: null, // Apple does not include name in the identity token
      };
    } catch (err: unknown) {
      if (err instanceof AppException) {
        throw err;
      }
      this.logger.warn(
        `Apple token verification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new AppException(ErrorCode.INVALID_ID_TOKEN, 'Apple token verification failed');
    }
  }
}
