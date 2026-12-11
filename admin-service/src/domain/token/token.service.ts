import * as crypto from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import * as jose from 'jose';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { ADMIN_ROLES, AdminRole } from '../../common/types/admin.types';
import { normalizePemKey } from './pem-key';

export interface AdminTokenPayload {
  sub: string;
  role: AdminRole;
  type: 'admin';
}

@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);
  private readonly kid: string;
  private readonly accessTokenTtlS: number;
  private readonly cachedPrivateKeyObj: crypto.KeyObject;
  private readonly cachedPublicKeyObj: crypto.KeyObject;
  private readonly cachedJwks: { keys: jose.JWK[] };

  constructor(private readonly config: AppConfig) {
    const rawPrivateKey = this.config.adminJwtPrivateKey;
    const rawPublicKey = this.config.adminJwtPublicKey;
    this.kid = this.config.adminJwtKid;
    this.accessTokenTtlS = this.config.accessTokenTtlS;

    const normalizedPrivate = normalizePemKey(rawPrivateKey);
    const normalizedPublic = normalizePemKey(rawPublicKey);

    if (!normalizedPrivate && !normalizedPublic) {
      if (this.config.nodeEnv === 'production') {
        throw new Error(
          'Invalid JWT key configuration: ADMIN_JWT_PRIVATE_KEY and ADMIN_JWT_PUBLIC_KEY are required in production.',
        );
      }
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      this.cachedPrivateKeyObj = crypto.createPrivateKey(privateKey);
      this.cachedPublicKeyObj = crypto.createPublicKey(publicKey);
      this.logger.warn('ADMIN_JWT keys not configured; generated ephemeral dev/test RSA keypair');
    } else if (!normalizedPrivate || !normalizedPublic) {
      throw new Error(
        'Invalid JWT key configuration: both ADMIN_JWT_PRIVATE_KEY and ADMIN_JWT_PUBLIC_KEY must be set.',
      );
    } else {
      this.cachedPrivateKeyObj = this.parsePrivateKeyOrFail(normalizedPrivate);
      this.cachedPublicKeyObj = this.parsePublicKeyOrFail(normalizedPublic);
      this.assertKeysMatchOrFail(this.cachedPrivateKeyObj, this.cachedPublicKeyObj);
    }

    this.cachedJwks = this.buildJwks(this.cachedPublicKeyObj);
  }

  private parsePrivateKeyOrFail(pem: string): crypto.KeyObject {
    try {
      const keyObj = crypto.createPrivateKey(pem);
      if (keyObj.asymmetricKeyType !== 'rsa') {
        throw new Error(`Expected RSA key, got ${keyObj.asymmetricKeyType ?? 'unknown'}.`);
      }
      return keyObj;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid ADMIN_JWT_PRIVATE_KEY: ${detail}`);
    }
  }

  private parsePublicKeyOrFail(pem: string): crypto.KeyObject {
    try {
      const keyObj = crypto.createPublicKey(pem);
      if (keyObj.asymmetricKeyType !== 'rsa') {
        throw new Error(`Expected RSA key, got ${keyObj.asymmetricKeyType ?? 'unknown'}.`);
      }
      return keyObj;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid ADMIN_JWT_PUBLIC_KEY: ${detail}`);
    }
  }

  private assertKeysMatchOrFail(privateKey: crypto.KeyObject, publicKey: crypto.KeyObject): void {
    const derivedPublicDer = crypto
      .createPublicKey(privateKey)
      .export({ type: 'spki', format: 'der' });
    const configuredPublicDer = publicKey.export({ type: 'spki', format: 'der' });
    if (!derivedPublicDer.equals(configuredPublicDer)) {
      throw new Error('ADMIN_JWT_PUBLIC_KEY does not match ADMIN_JWT_PRIVATE_KEY.');
    }
  }

  private buildJwks(publicKey: crypto.KeyObject): { keys: jose.JWK[] } {
    const exported = publicKey.export({ format: 'jwk' }) as jose.JWK;
    return {
      keys: [
        {
          kty: exported.kty,
          n: exported.n,
          e: exported.e,
          kid: this.kid,
          alg: 'RS256',
          use: 'sig',
        },
      ],
    };
  }

  /**
   * Generates RS256 admin JWT access token (15 min default) with sub, role, type='admin'.
   */
  async generateAccessToken(options: { sub: string; role: AdminRole }): Promise<string> {
    const pkcs8Pem = this.cachedPrivateKeyObj.export({ type: 'pkcs8', format: 'pem' }) as string;
    const privateKey = await jose.importPKCS8(pkcs8Pem, 'RS256');

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + this.accessTokenTtlS;

    return new jose.SignJWT({
      sub: options.sub,
      role: options.role,
      type: 'admin',
    })
      .setProtectedHeader({ alg: 'RS256', kid: this.kid, typ: 'JWT' })
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(privateKey);
  }

  /**
   * Verifies RS256 admin JWT. Strictly rejects user/guest JWTs, alg:none, or invalid roles.
   */
  async verifyAccessToken(token: string): Promise<AdminTokenPayload> {
    try {
      const spkiPem = this.cachedPublicKeyObj.export({ type: 'spki', format: 'pem' }) as string;
      const publicKey = await jose.importSPKI(spkiPem, 'RS256');

      const { payload, protectedHeader } = await jose.jwtVerify(token, publicKey, {
        algorithms: ['RS256'],
      });

      if (protectedHeader.alg !== 'RS256') {
        throw new AppException(ErrorCode.UNAUTHENTICATED, 'Unsupported algorithm');
      }

      if (payload['type'] !== 'admin' || 'sub_type' in payload) {
        throw new AppException(ErrorCode.UNAUTHENTICATED, 'Invalid token type for admin API');
      }

      if (
        typeof payload.sub !== 'string' ||
        payload.sub.length === 0 ||
        typeof payload['role'] !== 'string' ||
        !ADMIN_ROLES.includes(payload['role'] as AdminRole)
      ) {
        throw new AppException(ErrorCode.UNAUTHENTICATED, 'Malformed admin token claims');
      }

      return {
        sub: payload.sub,
        role: payload['role'] as AdminRole,
        type: 'admin',
      };
    } catch (err: unknown) {
      if (err instanceof AppException) {
        throw err;
      }
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Invalid or expired admin access token');
    }
  }

  /**
   * Generates a 256-bit random refresh token and returns raw + sha256 hash.
   */
  generateRefreshToken(): { raw: string; hash: string } {
    const raw = `art_${crypto.randomBytes(32).toString('hex')}`;
    const hash = this.hashRefreshToken(raw);
    return { raw, hash };
  }

  hashRefreshToken(raw: string): string {
    return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
  }

  async getJwks(): Promise<{ keys: jose.JWK[] }> {
    return this.cachedJwks;
  }
}
