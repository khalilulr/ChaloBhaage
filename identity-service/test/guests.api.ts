import request from 'supertest';
import { createTestApp, TestContext } from './helpers/test-setup';

describe('Guests API (Android first open flow)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it('POST /v1/guests should reject device_id shorter than 8 characters with 422 VALIDATION_FAILED', async () => {
    const res = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({ device_id: 'short' })
      .expect(422);

    expect(res.body.data).toBeNull();
    expect(res.body.error).toBeDefined();
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('POST /v1/guests should reject missing device_id with 422 VALIDATION_FAILED', async () => {
    const res = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({})
      .expect(422);

    expect(res.body.data).toBeNull();
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('POST /v1/guests should create a new guest with valid device_id and return 201 with envelope', async () => {
    const deviceId = `android-device-${Date.now()}`;
    const res = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({ device_id: deviceId })
      .expect(201);

    expect(res.body.error).toBeNull();
    expect(res.body.data).toBeDefined();
    expect(res.body.data.guest_id.startsWith('g_')).toBe(true);
    expect(typeof res.body.data.access_token).toBe('string');
    expect(res.body.data.refresh_token.startsWith('rt_')).toBe(true);
    expect(typeof res.body.data.expires_at).toBe('string');
  });

  it('POST /v1/guests should reuse existing active guest for same device_id and return 200', async () => {
    const deviceId = `reusable-device-${Date.now()}`;

    // First call: creates guest (201)
    const firstRes = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({ device_id: deviceId })
      .expect(201);

    const guestId = firstRes.body.data.guest_id;

    // Second call: reuses existing active guest (200)
    const secondRes = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .send({ device_id: deviceId })
      .expect(200);

    expect(secondRes.body.error).toBeNull();
    expect(secondRes.body.data.guest_id).toBe(guestId);
    expect(secondRes.body.data.refresh_token).not.toBe(firstRes.body.data.refresh_token);
  });

  it('POST /v1/guests should honor Idempotency-Key and return exact initial response', async () => {
    const idempKey = `idemp-${Date.now()}`;
    const payload = { device_id: `idemp-device-${Date.now()}` };

    const first = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .set('Idempotency-Key', idempKey)
      .send(payload)
      .expect(201);

    const second = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .set('Idempotency-Key', idempKey)
      .send(payload)
      .expect(201);

    expect(second.body.data.guest_id).toBe(first.body.data.guest_id);
    expect(second.body.data.access_token).toBe(first.body.data.access_token);
  });

  it('POST /v1/guests should reject Idempotency-Key reuse with different payload with 409 IDEMPOTENCY_CONFLICT', async () => {
    const idempKey = `conflict-key-${Date.now()}`;

    await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .set('Idempotency-Key', idempKey)
      .send({ device_id: 'device-first-payload' })
      .expect(201);

    const conflict = await request(ctx.app.getHttpServer())
      .post('/v1/guests')
      .set('Idempotency-Key', idempKey)
      .send({ device_id: 'device-different-payload' })
      .expect(409);

    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
