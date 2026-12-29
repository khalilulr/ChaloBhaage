import request from 'supertest';
import { createTestApp, TestContext } from './helpers/test-setup';

describe('Me API (/v1/me, Profile, Patch, Delete, Export)', () => {
  let ctx: TestContext;
  let userToken: string;
  let guestToken: string;
  let userId: string;

  beforeAll(async () => {
    ctx = await createTestApp();

    // Create a user
    const userRes = await request(ctx.app.getHttpServer())
      .post('/v1/auth/signup')
      .send({
        provider: 'email',
        email: `me_test_${Date.now()}@example.com`,
        password: 'Password123!',
        display_name: 'Original Name',
      })
      .expect(201);

    userId = userRes.body.data.user_id;
    userToken = userRes.body.data.access_token;

    // Create a guest
    const guestRes = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({ device_id: `me-guest-device-${Date.now()}` })
      .expect(201);

    guestToken = guestRes.body.data.access_token;
  }, 120_000);

  afterAll(async () => {
    await ctx.cleanup();
  });

  describe('GET /v1/me', () => {
    it('should return user profile with extended fields for user bearer token', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/v1/me')
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);

      expect(res.body.error).toBeNull();
      expect(res.body.data.id).toBe(userId);
      expect(res.body.data.type).toBe('user');
      expect(res.body.data.display_name).toBe('Original Name');
      expect(res.body.data.premium).toBe(false);
      expect(res.body.data.height_cm).toBeNull();
      expect(res.body.data.height_unit).toBeNull();
      expect(res.body.data.birth_year).toBeNull();
      expect(res.body.data.account_status).toBe('active');
      expect(res.body.data.scheduled_for).toBeNull();
      expect(res.body.data.consents).toEqual({
        terms_accepted_at: null,
        gps_processing: false,
        area_ranks: false,
        marketing: false,
      });
      expect(typeof res.body.data.created_at).toBe('string');
    });

    it('should return guest profile for guest bearer token', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/v1/me')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(200);

      expect(res.body.error).toBeNull();
      expect(res.body.data.type).toBe('guest');
      expect(res.body.data.id.startsWith('g_')).toBe(true);
      expect(typeof res.body.data.expires_at).toBe('string');
    });

    it('should reject unauthenticated request with 401 UNAUTHENTICATED', async () => {
      const res = await request(ctx.app.getHttpServer()).get('/v1/me').expect(401);

      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });
  });

  describe('PATCH /v1/me', () => {
    it('should update display_name, height, birth_year, and consents for user token', async () => {
      const acceptedAt = '2026-12-15T10:00:00.000Z';
      const res = await request(ctx.app.getHttpServer())
        .patch('/v1/me')
        .set('Authorization', `Bearer ${userToken}`)
        .send({
          display_name: 'Updated Name',
          height_cm: 174,
          height_unit: 'cm',
          birth_year: 1995,
          consents: {
            terms_accepted_at: acceptedAt,
            gps_processing: true,
            area_ranks: true,
            marketing: false,
          },
        })
        .expect(200);

      expect(res.body.data.display_name).toBe('Updated Name');
      expect(res.body.data.height_cm).toBe(174);
      expect(res.body.data.height_unit).toBe('cm');
      expect(res.body.data.birth_year).toBe(1995);
      expect(res.body.data.consents).toEqual({
        terms_accepted_at: acceptedAt,
        gps_processing: true,
        area_ranks: true,
        marketing: false,
      });

      const getRes = await request(ctx.app.getHttpServer())
        .get('/v1/me')
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);
      expect(getRes.body.data.consents.gps_processing).toBe(true);
    });

    it('should reject invalid display_name > 24 chars, invalid birth_year, or invalid height_unit with 422', async () => {
      await request(ctx.app.getHttpServer())
        .patch('/v1/me')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ display_name: 'A'.repeat(25) })
        .expect(422);

      await request(ctx.app.getHttpServer())
        .patch('/v1/me')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ birth_year: 1850 })
        .expect(422);

      await request(ctx.app.getHttpServer())
        .patch('/v1/me')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ height_unit: 'inches' })
        .expect(422);
    });

    it('should forbid guest token from updating profile with 403 FORBIDDEN', async () => {
      const res = await request(ctx.app.getHttpServer())
        .patch('/v1/me')
        .set('Authorization', `Bearer ${guestToken}`)
        .send({ display_name: 'Hacker Guest' })
        .expect(403);

      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  describe('DELETE /v1/me & POST /v1/me/cancel-deletion', () => {
    it('should forbid guest token from requesting or cancelling account deletion with 403', async () => {
      const delRes = await request(ctx.app.getHttpServer())
        .delete('/v1/me')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(403);
      expect(delRes.body.error.code).toBe('FORBIDDEN');

      const cancelRes = await request(ctx.app.getHttpServer())
        .post('/v1/me/cancel-deletion')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(403);
      expect(cancelRes.body.error.code).toBe('FORBIDDEN');
    });

    it('should mark pending_deletion (7-day grace), allow login & sessions, and support cancellation', async () => {
      const email = `to_delete_${Date.now()}@example.com`;
      const password = 'Password123!';
      const freshUser = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email,
          password,
          display_name: 'To Delete',
        })
        .expect(201);

      const accessToken = freshUser.body.data.access_token as string;
      const refreshToken = freshUser.body.data.refresh_token as string;

      const res = await request(ctx.app.getHttpServer())
        .delete('/v1/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(202);

      expect(res.body.data.status).toBe('pending_deletion');
      expect(typeof res.body.data.scheduled_for).toBe('string');

      // Session refresh and login still succeed during grace period
      const refresh = await request(ctx.app.getHttpServer())
        .post('/v1/auth/refresh')
        .send({ refresh_token: refreshToken })
        .expect(200);
      expect(typeof refresh.body.data.access_token).toBe('string');

      const loginDuringGrace = await request(ctx.app.getHttpServer())
        .post('/v1/auth/login')
        .send({ provider: 'email', email, password })
        .expect(200);
      expect(loginDuringGrace.body.data.account_status).toBe('pending_deletion');
      expect(loginDuringGrace.body.data.scheduled_for).toBe(res.body.data.scheduled_for);

      // GET /v1/me exposes account_status and scheduled_for
      const meDuringGrace = await request(ctx.app.getHttpServer())
        .get('/v1/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);
      expect(meDuringGrace.body.data.account_status).toBe('pending_deletion');
      expect(meDuringGrace.body.data.scheduled_for).toBe(res.body.data.scheduled_for);

      // Cancel deletion restores active state
      const cancelRes = await request(ctx.app.getHttpServer())
        .post('/v1/me/cancel-deletion')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);
      expect(cancelRes.body.data).toEqual({ status: 'active' });

      const meAfterCancel = await request(ctx.app.getHttpServer())
        .get('/v1/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);
      expect(meAfterCancel.body.data.account_status).toBe('active');
      expect(meAfterCancel.body.data.scheduled_for).toBeNull();
    });
  });

  describe('POST /v1/me/merge-guest', () => {
    it('forbids guest callers and rejects mismatched guest token with 403', async () => {
      await request(ctx.app.getHttpServer())
        .post('/v1/me/merge-guest')
        .set('Authorization', `Bearer ${guestToken}`)
        .send({ guest_id: 'g_fake', guest_access_token: guestToken })
        .expect(403);

      const gRes = await request(ctx.app.getHttpServer())
        .post('/v1/guests')
        .send({ device_id: `merge-standalone-mismatch-${Date.now()}` })
        .expect(201);

      const mismatch = await request(ctx.app.getHttpServer())
        .post('/v1/me/merge-guest')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ guest_id: gRes.body.data.guest_id, guest_access_token: guestToken })
        .expect(403);
      expect(mismatch.body.error.code).toBe('GUEST_TOKEN_MISMATCH');
    });

    it('merges guest idempotently for same user and rejects different user with 409 GUEST_ALREADY_MERGED', async () => {
      const gRes = await request(ctx.app.getHttpServer())
        .post('/v1/guests')
        .send({ device_id: `merge-standalone-ok-${Date.now()}` })
        .expect(201);

      const guestIdToMerge = gRes.body.data.guest_id as string;
      const guestJwt = gRes.body.data.access_token as string;

      const first = await request(ctx.app.getHttpServer())
        .post('/v1/me/merge-guest')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ guest_id: guestIdToMerge, guest_access_token: guestJwt })
        .expect(202);
      expect(first.body.data).toEqual({ merge: 'queued' });

      // Repeat call by same user succeeds idempotently
      const repeat = await request(ctx.app.getHttpServer())
        .post('/v1/me/merge-guest')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ guest_id: guestIdToMerge, guest_access_token: guestJwt })
        .expect(202);
      expect(repeat.body.data).toEqual({ merge: 'queued' });

      // Another user cannot merge the already-merged guest
      const otherUser = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email: `other_merge_${Date.now()}@example.com`,
          password: 'Password123!',
          display_name: 'Other Merger',
        })
        .expect(201);

      const conflict = await request(ctx.app.getHttpServer())
        .post('/v1/me/merge-guest')
        .set('Authorization', `Bearer ${otherUser.body.data.access_token}`)
        .send({ guest_id: guestIdToMerge, guest_access_token: guestJwt })
        .expect(409);
      expect(conflict.body.error.code).toBe('GUEST_ALREADY_MERGED');
    });
  });

  describe('GET /v1/me/export', () => {
    it('should forbid guest token from requesting data export with 403', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/v1/me/export')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(403);

      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('should queue data export for user token with 202 and return export ticket', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/v1/me/export')
        .set('Authorization', `Bearer ${userToken}`)
        .expect(202);

      expect(res.body.data.export_id.startsWith('ex_')).toBe(true);
      expect(res.body.data.status).toBe('preparing');
    });
  });
});
