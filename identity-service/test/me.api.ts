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
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  describe('GET /v1/me', () => {
    it('should return user profile for user bearer token', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/v1/me')
        .set('Authorization', `Bearer ${userToken}`)
        .expect(200);

      expect(res.body.error).toBeNull();
      expect(res.body.data.id).toBe(userId);
      expect(res.body.data.type).toBe('user');
      expect(res.body.data.display_name).toBe('Original Name');
      expect(res.body.data.premium).toBe(false);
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
      const res = await request(ctx.app.getHttpServer())
        .get('/v1/me')
        .expect(401);

      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });
  });

  describe('PATCH /v1/me', () => {
    it('should update display name for user token and return 200', async () => {
      const res = await request(ctx.app.getHttpServer())
        .patch('/v1/me')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ display_name: 'Updated Name' })
        .expect(200);

      expect(res.body.data.display_name).toBe('Updated Name');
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

  describe('DELETE /v1/me', () => {
    it('should forbid guest token from requesting account deletion with 403', async () => {
      const res = await request(ctx.app.getHttpServer())
        .delete('/v1/me')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(403);

      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('should queue account deletion for user token with 202', async () => {
      // Create a fresh user specifically for deletion
      const freshUser = await request(ctx.app.getHttpServer())
        .post('/v1/auth/signup')
        .send({
          provider: 'email',
          email: `to_delete_${Date.now()}@example.com`,
          password: 'Password123!',
          display_name: 'To Delete',
        })
        .expect(201);

      const res = await request(ctx.app.getHttpServer())
        .delete('/v1/me')
        .set('Authorization', `Bearer ${freshUser.body.data.access_token}`)
        .expect(202);

      expect(res.body.data.status).toBe('deletion_queued');
      expect(res.body.data.completes_within_days).toBe(7);

      // After deletion, refresh with that user token should fail
      const refresh = await request(ctx.app.getHttpServer())
        .post('/v1/auth/refresh')
        .send({ refresh_token: freshUser.body.data.refresh_token })
        .expect(401);

      expect(refresh.body.error.code).toBe('UNAUTHENTICATED');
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
