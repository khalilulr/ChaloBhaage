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

  async start(): Promise<void> {
    await this.addKey('test-key-1');

    this.server = http.createServer((req, res) => {
      if (req.url === '/.well-known/jwks.json') {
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
      throw new Error(`Unknown kid: ${kid}`);
    }

    return new SignJWT({
      sub: opts.sub ?? 'u_test_1',
      sub_type: opts.sub_type ?? 'user',
      premium: opts.premium ?? false,
    })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuedAt()
      .setExpirationTime(opts.expiresIn ?? '15m')
      .sign(key);
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
  }
}
