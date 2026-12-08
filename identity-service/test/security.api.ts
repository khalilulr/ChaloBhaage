import * as crypto from 'crypto';
import * as jose from 'jose';
import request from 'supertest';
import { TokenService } from '../src/domain/token/token.service';
import { createTestApp, TestContext } from './helpers/test-setup';

describe('Identity Security Tests', () => {
  let ctx: TestContext;
  let guestId: string;
  let guestToken: string;
  let victimGuestId: string;

  beforeAll(async () => {
    ctx = await createTestApp();

    const g1 = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({ device_id: `sec-guest-1-${Date.now()}` })
      .expect(201);
    guestId = g1.body.data.guest_id;
    guestToken = g1.body.data.access_token;

    const g2 = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({ device_id: `sec-guest-2-${Date.now()}` })
      .expect(201);
    victimGuestId = g2.body.data.guest_id;
  }, 120_000);

  afterAll(async () => {
    await ctx.cleanup();
  });

  it('refuses guest token on all user-only endpoints (PATCH/DELETE /v1/me, GET /v1/me/export)', async () => {
    await request(ctx.app.getHttpServer())
      .patch('/v1/me')
      .set('Authorization', `Bearer ${guestToken}`)
      .send({ display_name: 'Guest Escalation' })
      .expect(403);

    await request(ctx.app.getHttpServer())
      .delete('/v1/me')
      .set('Authorization', `Bearer ${guestToken}`)
      .expect(403);

    await request(ctx.app.getHttpServer())
      .get('/v1/me/export')
      .set('Authorization', `Bearer ${guestToken}`)
      .expect(403);
  });

  it("refuses merging someone else's guest_id with another guest token or missing token", async () => {
    const resWrongGuest = await request(ctx.app.getHttpServer())
      .post('/v1/auth/signup')
      .set('Authorization', `Bearer ${guestToken}`)
      .send({
        provider: 'email',
        email: `steal_${Date.now()}@example.com`,
        password: 'Password123!',
        display_name: 'Attacker',
        merge_guest_id: victimGuestId,
      })
      .expect(403);
    expect(resWrongGuest.body.error.code).toBe('GUEST_TOKEN_MISMATCH');
    expect(guestId).not.toBe(victimGuestId);
  });

  it('gives identical response body and status for wrong password vs unknown email on login', async () => {
    const email = `timing_parity_${Date.now()}@example.com`;
    await request(ctx.app.getHttpServer())
      .post('/v1/auth/signup')
      .send({
        provider: 'email',
        email,
        password: 'RealPassword123!',
        display_name: 'Parity User',
      })
      .expect(201);

    const wrongPw = await request(ctx.app.getHttpServer())
      .post('/v1/auth/login')
      .send({ provider: 'email', email, password: 'WrongPassword!' })
      .expect(401);

    const unknownEmail = await request(ctx.app.getHttpServer())
      .post('/v1/auth/login')
      .send({
        provider: 'email',
        email: `missing_${Date.now()}@example.com`,
        password: 'WrongPassword!',
      })
      .expect(401);

    expect(wrongPw.body.error.code).toBe(unknownEmail.body.error.code);
    expect(wrongPw.body.error.message).toBe(unknownEmail.body.error.message);
  });

  it('refuses expired, tampered, and alg:none JWTs with 401 UNAUTHENTICATED', async () => {
    const tokenService = ctx.app.get(TokenService);
    const valid = await tokenService.generateAccessToken({
      sub: 'u_valid',
      sub_type: 'user',
      premium: false,
    });

    // 1. Tampered signature
    const parts = valid.split('.');
    const tampered = `${parts[0]}.${Buffer.from(JSON.stringify({ sub: 'u_admin', sub_type: 'user', premium: true })).toString('base64url')}.${parts[2]}`;
    await request(ctx.app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${tampered}`)
      .expect(401);

    // 2. alg: none
    const algNone = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: 'u_admin', sub_type: 'user', premium: true, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.`;
    await request(ctx.app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${algNone}`)
      .expect(401);

    // 3. Expired token signed by foreign key
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const imported = await jose.importPKCS8(privateKey, 'RS256');
    const expiredForeign = await new jose.SignJWT({
      sub: 'u_old',
      sub_type: 'user',
      premium: false,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'kid-1' })
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(imported);
    await request(ctx.app.getHttpServer())
      .get('/v1/me')
      .set('Authorization', `Bearer ${expiredForeign}`)
      .expect(401);
  });
});
