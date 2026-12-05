import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as jose from 'jose';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { normalizePemKey } from './pem-key';

export interface TokenPayload {
  sub: string;
  sub_type: 'guest' | 'user';
  premium: boolean;
}

export interface GenerateTokenOptions {
  sub?: string;
  id?: string;
  sub_type?: 'guest' | 'user';
  type?: 'guest' | 'user';
  premium: boolean;
}

@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);
  private privateKeyPem: string;
  private publicKeyPem: string;
  private kid: string;
  private accessTokenTtlS: number;
  private cachedPublicKeyObj: crypto.KeyObject;
  private cachedPrivateKeyObj: crypto.KeyObject;
  private cachedJwks: { keys: jose.JWK[] };

  constructor(private readonly config: ConfigService) {
    const rawPrivateKey = this.config.get<string>('app.jwt.privateKey', '') ?? '';
    const rawPublicKey = this.config.get<string>('app.jwt.publicKey', '') ?? '';
    this.kid = this.config.get<string>('app.jwt.kid', 'kid-1');
    this.accessTokenTtlS = this.config.get<number>('app.jwt.accessTokenTtlS', 900);

    const normalizedPrivate = normalizePemKey(rawPrivateKey);
    const normalizedPublic = normalizePemKey(rawPublicKey);
    const nodeEnv = this.config.get<string>('app.nodeEnv', process.env.NODE_ENV ?? 'development');

    if (!normalizedPrivate && !normalizedPublic) {
      if (nodeEnv === 'production') {
        throw new Error(
          'Invalid JWT key configuration at startup: JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required when NODE_ENV=production.',
        );
      }
      // Dev/test fallback when no keys are configured at all
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      this.privateKeyPem = privateKey;
      this.publicKeyPem = publicKey;
      this.cachedPrivateKeyObj = crypto.createPrivateKey(this.privateKeyPem);
      this.cachedPublicKeyObj = crypto.createPublicKey(this.publicKeyPem);
      this.logger.warn('JWT keys not found in environment; generated ephemeral dev keypair');
    } else if (!normalizedPrivate || !normalizedPublic) {
      throw new Error(
        'Invalid JWT key configuration at startup: both JWT_PRIVATE_KEY and JWT_PUBLIC_KEY must be set.',
      );
    } else {
      this.privateKeyPem = normalizedPrivate;
      this.publicKeyPem = normalizedPublic;
      this.cachedPrivateKeyObj = this.parsePrivateKeyOrFail(this.privateKeyPem);
      this.cachedPublicKeyObj = this.parsePublicKeyOrFail(this.publicKeyPem);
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
      throw new Error(
        `Invalid JWT_PRIVATE_KEY at startup: must be a valid RSA private key in PEM format (real newlines or escaped "\\n"). (${detail})`,
      );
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
      throw new Error(
        `Invalid JWT_PUBLIC_KEY at startup: must be a valid RSA public key in PEM format (real newlines or escaped "\\n"). (${detail})`,
      );
    }
  }

  private assertKeysMatchOrFail(privateKey: crypto.KeyObject, publicKey: crypto.KeyObject): void {
    const derivedPublicDer = crypto
      .createPublicKey(privateKey)
      .export({ type: 'spki', format: 'der' });
    const configuredPublicDer = publicKey.export({ type: 'spki', format: 'der' });
    if (!derivedPublicDer.equals(configuredPublicDer)) {
      throw new Error(
        'Invalid JWT key configuration at startup: JWT_PUBLIC_KEY does not match JWT_PRIVATE_KEY.',
      );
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
   * Generates RS256 JWT access token with kid header and standard claims.
   */
  async generateAccessToken(options: GenerateTokenOptions): Promise<string> {
    const sub = options.sub || options.id;
    const subType = options.sub_type || options.type;

    if (!sub || !subType) {
      throw new Error('generateAccessToken requires sub (or id) and sub_type (or type)');
    }

    const pkcs8Pem = this.cachedPrivateKeyObj.export({ type: 'pkcs8', format: 'pem' }) as string;
    const privateKey = await jose.importPKCS8(pkcs8Pem, 'RS256');

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + this.accessTokenTtlS;

    return await new jose.SignJWT({
      sub,
      sub_type: subType,
      premium: options.premium,
    })
      .setProtectedHeader({ alg: 'RS256', kid: this.kid, typ: 'JWT' })
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(privateKey);
  }

  /**
   * Verifies RS256 JWT access token. Rejects alg:none or any other alg.
   */
  async verifyAccessToken(token: string): Promise<TokenPayload> {
    try {
      const spkiPem = this.cachedPublicKeyObj.export({ type: 'spki', format: 'pem' }) as string;
      const publicKey = await jose.importSPKI(spkiPem, 'RS256');

      const { payload, protectedHeader } = await jose.jwtVerify(token, publicKey, {
        algorithms: ['RS256'],
      });

      if (protectedHeader.alg !== 'RS256') {
        throw new AppException(ErrorCode.UNAUTHENTICATED, 'Unsupported algorithm');
      }

      if (!payload.sub || typeof payload['sub_type'] !== 'string') {
        throw new AppException(ErrorCode.UNAUTHENTICATED, 'Malformed token claims');
      }

      return {
        sub: payload.sub,
        sub_type: payload['sub_type'] as 'guest' | 'user',
        premium: Boolean(payload['premium']),
      };
    } catch (err: unknown) {
      if (err instanceof AppException) {
        throw err;
      }
      throw new AppException(ErrorCode.UNAUTHENTICATED, 'Invalid or expired access token');
    }
  }

  /**
   * Generates a 256-bit random refresh token and returns raw + sha256 hash.
   */
  generateRefreshToken(): { raw: string; hash: string } {
    const raw = `rt_${crypto.randomBytes(32).toString('hex')}`;
    const hash = this.hashRefreshToken(raw);
    return { raw, hash };
  }

  /**
   * Constant-time deterministic SHA-256 hash for high-entropy refresh tokens.
   */
  hashRefreshToken(raw: string): string {
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  /**
   * Returns pre-validated JWKS object for public signing key(s).
   */
  async getJwks(): Promise<{ keys: jose.JWK[] }> {
    return this.cachedJwks;
  }
}
