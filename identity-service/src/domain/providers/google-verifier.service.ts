import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';
import { ProviderTokenPayload, ProviderVerifier } from './provider-verifier.interface';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

@Injectable()
export class GoogleVerifierService implements ProviderVerifier {
  private readonly logger = new Logger(GoogleVerifierService.name);
  private readonly client: OAuth2Client;
  private readonly clientIds: string[];

  constructor(private readonly config: ConfigService) {
    this.client = new OAuth2Client();
    this.clientIds = this.config.get<string[]>('app.google.clientIds', []);
  }

  async verify(idToken: string): Promise<ProviderTokenPayload> {
    if (!idToken) {
      throw new AppException(ErrorCode.INVALID_ID_TOKEN, 'Missing Google ID token');
    }

    try {
      const ticket = await this.client.verifyIdToken({
        idToken,
        audience: this.clientIds.length > 0 ? this.clientIds : undefined,
      });

      const payload = ticket.getPayload();
      if (!payload || !payload.sub) {
        throw new AppException(ErrorCode.INVALID_ID_TOKEN, 'Invalid Google token payload');
      }

      return {
        providerSub: payload.sub,
        email: payload.email ? payload.email.toLowerCase() : null,
        emailVerified: Boolean(payload.email_verified),
        displayName: payload.name || payload.given_name || 'Google User',
      };
    } catch (err: unknown) {
      if (err instanceof AppException) {
        throw err;
      }
      this.logger.warn(
        `Google token verification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new AppException(ErrorCode.INVALID_ID_TOKEN, 'Google token verification failed');
    }
  }
}
