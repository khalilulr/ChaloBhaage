import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { exportJWK, generateKeyPair, JWK, KeyLike, SignJWT } from 'jose';

export interface SignTokenOptions {
  sub?: string;
  sub_type?: 'guest' | 'user';
  premium?: boolean;
  expiresIn?: string;
  kid?: string;
}

export class JwksTestServer {
  private server: http.Server | null = null;
  private port = 0;
  private privateKeys = new Map<string, KeyLike>();
  private publicJwks: JWK[] = [];
  public requestCount = 0;

  async start(): Promise<void> {
    await this.addKey('test-key-1');

    this.server = http.createServer((req, res) => {
      if (req.url === '/.well-known/jwks.json') {
        this.requestCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: this.publicJwks }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });
  }

  get jwksUrl(): string {
    return `http://127.0.0.1:${this.port}/.well-known/jwks.json`;
  }

  async addKey(kid: string): Promise<void> {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    jwk.kid = kid;
    jwk.use = 'sig';
    jwk.alg = 'RS256';
    this.privateKeys.set(kid, privateKey);
    this.publicJwks.push(jwk);
  }

  async signToken(opts: SignTokenOptions = {}): Promise<string> {
    const kid = opts.kid ?? 'test-key-1';
    const key = this.privateKeys.get(kid);
    if (!key) {
      throw new Error(`Unknown kid in JwksTestServer: ${kid}`);
    }

    const jwt = new SignJWT({
      sub: opts.sub ?? 'u_test_user_01',
      sub_type: opts.sub_type ?? 'user',
      premium: opts.premium ?? false,
    })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuedAt()
      .setExpirationTime(opts.expiresIn ?? '15m');

    return jwt.sign(key);
  }

  async signWithUnregisteredKey(kid = 'unknown-kid-99'): Promise<string> {
    const { privateKey } = await generateKeyPair('RS256');
    return new SignJWT({
      sub: 'u_test_user_01',
      sub_type: 'user',
      premium: false,
    })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(privateKey);
  }

  async signAlgNone(sub = 'u_test_user_01'): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub,
        sub_type: 'user',
        premium: false,
        iat: now,
        exp: now + 900,
      }),
    ).toString('base64url');
    return `${header}.${payload}.`;
  }

  async signHs256(sub = 'u_test_user_01'): Promise<string> {
    const secret = crypto.randomBytes(32);
    return new SignJWT({
      sub,
      sub_type: 'user',
      premium: false,
    })
      .setProtectedHeader({ alg: 'HS256', kid: 'test-key-1' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(secret);
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
  }
}
