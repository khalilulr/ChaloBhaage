import request from 'supertest';
import { PasswordResetEmailPayload } from '../src/modules/auth/password-reset-sender.interface';
import { createTestApp, TestContext } from './helpers/test-setup';

describe('Auth API (Signup, Login, Refresh, Logout, Merge)', () => {
  let ctx: TestContext;
  const sentResetEmails: PasswordResetEmailPayload[] = [];

  beforeAll(async () => {
    ctx = await createTestApp({
      onResetEmail: (payload) => sentResetEmails.push(payload),
    });
  }, 120_000);

  afterAll(async () => {
    await ctx.cleanup();
  });

  describe('POST /v1/auth/signup', () => {
    it('should create a new user account with email and return 201', async () => {
      const email = `riya_${Date.now()}@example.com`;
      const res = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email,
          password: 'Password123!',
          display_name: 'Riya',
        })
        .expect(201);

      expect(res.body.error).toBeNull();
      expect(res.body.data.user_id.startsWith('u_')).toBe(true);
      expect(typeof res.body.data.access_token).toBe('string');
      expect(res.body.data.refresh_token.startsWith('rt_')).toBe(true);
    });

    it('should reject duplicate email signup with 409 EMAIL_TAKEN', async () => {
      const email = `dup_${Date.now()}@example.com`;

      await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email,
          password: 'Password123!',
          display_name: 'Dup User',
        })
        .expect(201);

      const dupRes = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email: email.toUpperCase(), // Case insensitive check
          password: 'Password123!',
          display_name: 'Dup User 2',
        })
        .expect(409);

      expect(dupRes.body.error.code).toBe('EMAIL_TAKEN');
    });

    it('should reject email signup with password shorter than 8 chars with 422', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email: `shortpass_${Date.now()}@example.com`,
          password: 'short',
          display_name: 'Short Pass',
        })
        .expect(422);

      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('should support Google signup (Android primary OAuth) and return 201', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'google',
          id_token: 'valid.google.token',
        })
        .expect(201);

      expect(res.body.error).toBeNull();
      expect(res.body.data.user_id.startsWith('u_')).toBe(true);
    });

    it('should enforce merge security rule: reject merge without guest bearer token with 403 GUEST_TOKEN_MISMATCH', async () => {
      // 1. Create a guest
      const guestRes = await request(ctx.app.getHttpServer())
        .post('/v1/guests')
        .send({ device_id: `merge-device-${Date.now()}` })
        .expect(201);

      const guestId = guestRes.body.data.guest_id;

      // 2. Try signup with merge_guest_id but NO Authorization header
      const res = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email: `merge_attacker_${Date.now()}@example.com`,
          password: 'Password123!',
          display_name: 'Attacker',
          merge_guest_id: guestId,
        })
        .expect(403);

      expect(res.body.error.code).toBe('GUEST_TOKEN_MISMATCH');
    });

    it('should successfully merge guest into new user when valid guest bearer token is provided', async () => {
      // 1. Create a guest
      const guestRes = await request(ctx.app.getHttpServer())
        .post('/v1/guests')
        .send({ device_id: `merge-legit-device-${Date.now()}` })
        .expect(201);

      const guestId = guestRes.body.data.guest_id;
      const guestToken = guestRes.body.data.access_token;

      // 2. Signup with merge_guest_id and guest bearer token
      const signupRes = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .set('Authorization', `Bearer ${guestToken}`)
        .send({
          provider: 'email',
          email: `merged_user_${Date.now()}@example.com`,
          password: 'Password123!',
          display_name: 'Merged Runner',
          merge_guest_id: guestId,
        })
        .expect(201);

      expect(signupRes.body.data.merge).toBe('queued');

      // 3. Trying to merge the same guest again should fail with GUEST_ALREADY_MERGED (409)
      const repeatMerge = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .set('Authorization', `Bearer ${guestToken}`)
        .send({
          provider: 'email',
          email: `repeat_merge_${Date.now()}@example.com`,
          password: 'Password123!',
          display_name: 'Repeat Merge',
          merge_guest_id: guestId,
        })
        .expect(409);

      expect(repeatMerge.body.error.code).toBe('GUEST_ALREADY_MERGED');
    });
  });

  describe('POST /v1/auth/login', () => {
    const userEmail = `login_test_${Date.now()}@example.com`;
    const userPassword = 'CorrectPassword123!';

    beforeAll(async () => {
      await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email: userEmail,
          password: userPassword,
          display_name: 'Login User',
        })
        .expect(201);
    });

    it('should authenticate valid credentials with 200 and return tokens', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/v1/auth/login')
        .send({
          provider: 'email',
          email: userEmail,
          password: userPassword,
        })
        .expect(200);

      expect(res.body.error).toBeNull();
      expect(typeof res.body.data.access_token).toBe('string');
      expect(typeof res.body.data.refresh_token).toBe('string');
      expect(res.body.data.account_status).toBe('active');
      expect(res.body.data.scheduled_for).toBeNull();
    });

    it('should return generic INVALID_CREDENTIALS for wrong password', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/v1/auth/login')
        .send({
          provider: 'email',
          email: userEmail,
          password: 'WrongPassword!',
        })
        .expect(401);

      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('should return generic INVALID_CREDENTIALS for non-existent email (timing defended)', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/v1/auth/login')
        .send({
          provider: 'email',
          email: 'nonexistent@example.com',
          password: 'AnyPassword123!',
        })
        .expect(401);

      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    });
  });

  describe('POST /v1/auth/refresh (Rotation & Reuse Detection)', () => {
    it('should rotate refresh token and issue new token pair', async () => {
      // 1. Sign up user to obtain initial refresh token
      const signupRes = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email: `refresh_test_${Date.now()}@example.com`,
          password: 'Password123!',
          display_name: 'Refresh Tester',
        })
        .expect(201);

      const oldRefreshToken = signupRes.body.data.refresh_token;

      // 2. Perform rotation
      const refreshRes = await request(ctx.app.getHttpServer())
        .post('/v1/auth/refresh')
        .send({ refresh_token: oldRefreshToken })
        .expect(200);

      expect(refreshRes.body.data.access_token).toBeDefined();
      expect(refreshRes.body.data.refresh_token).toBeDefined();
      expect(refreshRes.body.data.refresh_token).not.toBe(oldRefreshToken);

      // 3. Presenting the old (already used) refresh token must revoke family and return REFRESH_TOKEN_REUSED (401)
      const reuseRes = await request(ctx.app.getHttpServer())
        .post('/v1/auth/refresh')
        .send({ refresh_token: oldRefreshToken })
        .expect(401);

      expect(reuseRes.body.error.code).toBe('REFRESH_TOKEN_REUSED');

      // 4. The new refresh token should also be revoked because the entire family was invalidated!
      const subsequentRes = await request(ctx.app.getHttpServer())
        .post('/v1/auth/refresh')
        .send({ refresh_token: refreshRes.body.data.refresh_token })
        .expect(401);

      expect(subsequentRes.body.error.code).toBe('UNAUTHENTICATED');
    });
  });

  describe('POST /v1/auth/logout', () => {
    it('should revoke session family on logout and return 204', async () => {
      const signup = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email: `logout_test_${Date.now()}@example.com`,
          password: 'Password123!',
          display_name: 'Logout User',
        })
        .expect(201);

      const { access_token, refresh_token } = signup.body.data;

      // Logout with Bearer access token
      await request(ctx.app.getHttpServer())
        .post('/v1/auth/logout')
        .set('Authorization', `Bearer ${access_token}`)
        .send({ refresh_token })
        .expect(204);

      // Subsequent refresh must fail with 401
      const refresh = await request(ctx.app.getHttpServer())
        .post('/v1/auth/refresh')
        .send({ refresh_token })
        .expect(401);

      expect(refresh.body.error.code).toBe('UNAUTHENTICATED');
    });
  });

  describe('POST /v1/auth/forgot-password & /reset-password', () => {
    it('returns 202 { sent: true } even for unknown emails, then rate limits repeated attempts', async () => {
      const unknownEmail = `unknown_reset_${Date.now()}@example.com`;
      const first = await request(ctx.app.getHttpServer())
        .post('/v1/auth/forgot-password')
        .send({ email: unknownEmail })
        .expect(202);
      expect(first.body.error).toBeNull();
      expect(first.body.data).toEqual({ sent: true });

      // Default limit is 5 requests per email
      for (let i = 0; i < 4; i++) {
        await request(ctx.app.getHttpServer())
          .post('/v1/auth/forgot-password')
          .send({ email: unknownEmail })
          .expect(202);
      }

      const limited = await request(ctx.app.getHttpServer())
        .post('/v1/auth/forgot-password')
        .send({ email: unknownEmail })
        .expect(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
    });

    it('rejects invalid reset tokens with 400 INVALID_RESET_TOKEN', async () => {
      const res = await request(ctx.app.getHttpServer())
        .post('/v1/auth/reset-password')
        .send({
          token: 'invalid-reset-token-1234567890',
          new_password: 'NewPassword123!',
        })
        .expect(400);

      expect(res.body.error.code).toBe('INVALID_RESET_TOKEN');
    });

    it('issues single-use reset token, resets password, revokes sessions, and blocks token reuse', async () => {
      const email = `reset_flow_${Date.now()}@example.com`;
      const signup = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email,
          password: 'OldPassword123!',
          display_name: 'Reset Flow',
        })
        .expect(201);

      const oldRefreshToken = signup.body.data.refresh_token as string;
      const beforeCount = sentResetEmails.length;

      await request(ctx.app.getHttpServer())
        .post('/v1/auth/forgot-password')
        .send({ email })
        .expect(202);

      expect(sentResetEmails.length).toBe(beforeCount + 1);
      const resetLink = new URL(sentResetEmails[sentResetEmails.length - 1].resetUrl);
      const token = resetLink.searchParams.get('token');
      expect(token).toBeTruthy();

      const resetRes = await request(ctx.app.getHttpServer())
        .post('/v1/auth/reset-password')
        .send({ token, new_password: 'NewStrongPassword123!' })
        .expect(200);
      expect(resetRes.body.data).toEqual({ reset: true });

      // Token must be single-use
      const replayRes = await request(ctx.app.getHttpServer())
        .post('/v1/auth/reset-password')
        .send({ token, new_password: 'AnotherPassword123!' })
        .expect(400);
      expect(replayRes.body.error.code).toBe('INVALID_RESET_TOKEN');

      // Existing sessions must be revoked
      await request(ctx.app.getHttpServer())
        .post('/v1/auth/refresh')
        .send({ refresh_token: oldRefreshToken })
        .expect(401);

      // Old password fails, new password succeeds
      await request(ctx.app.getHttpServer())
        .post('/v1/auth/login')
        .send({ provider: 'email', email, password: 'OldPassword123!' })
        .expect(401);

      await request(ctx.app.getHttpServer())
        .post('/v1/auth/login')
        .send({ provider: 'email', email, password: 'NewStrongPassword123!' })
        .expect(200);
    });
  });
});
