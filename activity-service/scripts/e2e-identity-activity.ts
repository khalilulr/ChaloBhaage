import { execSync } from 'child_process';
import * as zlib from 'zlib';
import { generateSteadyRun } from '../src/domain/fixtures/synthetic-tracks';

const IDENTITY_URL = process.env['IDENTITY_URL'] ?? 'http://127.0.0.1:3001';
const ACTIVITY_URL = process.env['ACTIVITY_URL'] ?? 'http://127.0.0.1:3002';
const IDENTITY_PG_CONTAINER = process.env['IDENTITY_PG_CONTAINER'] ?? 'dev-identity-postgres';

interface Envelope<T> {
  data: T | null;
  error: { code: string; message: string; details?: unknown } | null;
}

async function waitForReady(url: string, label: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`${label} did not become ready at ${url}`);
}

async function waitForCondition<T>(
  fn: () => Promise<T | null | false | undefined>,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function main(): Promise<void> {
  await waitForReady(`${IDENTITY_URL}/health/ready`, 'identity-service');
  await waitForReady(`${ACTIVITY_URL}/health/ready`, 'activity-service');

  // Verify real identity-service JWKS is reachable (no fake JWKS server)
  const jwksRes = await fetch(`${IDENTITY_URL}/.well-known/jwks.json`);
  if (!jwksRes.ok) {
    throw new Error(`Real identity JWKS failed with ${jwksRes.status}`);
  }
  const jwks = (await jwksRes.json()) as { keys?: unknown[] };
  if (!Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    throw new Error(`Invalid real JWKS response: ${JSON.stringify(jwks)}`);
  }
  console.log('1. Verified real identity-service JWKS:', `${jwks.keys.length} key(s)`);

  // 1. Guest gets a token from identity-service
  const deviceId = `e2e-device-${Date.now()}`;
  const guestRes = await fetch(`${IDENTITY_URL}/v1/guests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ device_id: deviceId }),
  });
  const guestJson = (await guestRes.json()) as Envelope<{
    guest_id: string;
    access_token: string;
  }>;
  if (guestRes.status !== 201 || !guestJson.data?.access_token) {
    throw new Error(`Guest creation failed (${guestRes.status}): ${JSON.stringify(guestJson)}`);
  }
  const { guest_id: guestId, access_token: guestToken } = guestJson.data;
  console.log('2. Created guest on identity-service:', guestId);

  // 2. Guest uploads a run (gzip) to activity-service using real identity JWT
  const basePts = generateSteadyRun(3_200, 300, 10);
  const t0 = basePts[0].t;
  const track = basePts.map((p) => ({ ...p, t: p.t - t0 }));
  const now = Date.now();
  const clientRunId = `e2e-run-${String(now).slice(-10)}`;

  const uploadBody = zlib.gzipSync(
    Buffer.from(
      JSON.stringify({
        client_run_id: clientRunId,
        activity_type: 'run',
        started_at: new Date(now - 25 * 60_000).toISOString(),
        ended_at: new Date(now - 60_000).toISOString(),
        duration_s: 1400,
        reported_distance_m: 3200,
        track,
      }),
      'utf-8',
    ),
  );

  const uploadRes = await fetch(`${ACTIVITY_URL}/v1/activities`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${guestToken}`,
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'idempotency-key': clientRunId,
      'x-trace-id': `e2e-trace-${clientRunId}`,
    },
    body: uploadBody,
  });
  const uploadJson = (await uploadRes.json()) as Envelope<{
    activity_id: string;
    status: string;
    estimated_coins: number;
  }>;
  if (uploadRes.status !== 202 || !uploadJson.data?.activity_id) {
    throw new Error(`Upload failed (${uploadRes.status}): ${JSON.stringify(uploadJson)}`);
  }
  const activityId = uploadJson.data.activity_id;
  console.log('3. Uploaded run as guest to activity-service:', activityId);

  // 3. Sign up with merge_guest_id (passing guest Bearer token per identity contract)
  const email = `e2e_${now}@example.com`;
  const signupRes = await fetch(`${IDENTITY_URL}/v1/auth/signup`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${guestToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      provider: 'email',
      email,
      password: 'Password123!',
      display_name: 'E2E Runner',
      merge_guest_id: guestId,
    }),
  });
  const signupJson = (await signupRes.json()) as Envelope<{
    user: { id: string };
    access_token: string;
    merge_id?: string;
  }>;
  if (signupRes.status !== 201 || !signupJson.data?.access_token) {
    throw new Error(`Signup+merge failed (${signupRes.status}): ${JSON.stringify(signupJson)}`);
  }
  const {
    user: { id: userId },
    access_token: userToken,
    merge_id: mergeId,
  } = signupJson.data;
  console.log('4. Signed up & initiated merge on identity-service:', { userId, mergeId });

  // 4. Wait for account.merged -> activity-service repoints ownership & GET /v1/activities lists it under new user
  const listedRun = await waitForCondition(async () => {
    const listRes = await fetch(`${ACTIVITY_URL}/v1/activities`, {
      headers: { authorization: `Bearer ${userToken}` },
    });
    if (!listRes.ok) return false;
    const listJson = (await listRes.json()) as Envelope<{
      items: Array<{ id: string; type: string; status: string }>;
    }>;
    return listJson.data?.items.find((item) => item.id === activityId) ?? false;
  }, 'run appearing in new user GET /v1/activities');
  console.log('5. Verified run migrated & visible in GET /v1/activities:', listedRun);

  // 5. Verify account.merge.acked reached identity-service (removed 'activity' from merge_requests.pending_services)
  const mergeState = await waitForCondition(async () => {
    const out = execSync(
      `docker exec ${IDENTITY_PG_CONTAINER} psql -U identity -d identity_db -t -A -c "SELECT state || '|' || array_to_string(pending_services, ',') FROM merge_requests WHERE guest_id = '${guestId}' LIMIT 1;"`,
      { encoding: 'utf-8' },
    ).trim();
    if (!out) return false;
    const [state, pendingCsv] = out.split('|');
    const pending = (pendingCsv ?? '').split(',').filter(Boolean);
    return !pending.includes('activity') ? { state, pending } : false;
  }, 'account.merge.acked processed by identity-service');
  console.log('6. Verified identity-service processed account.merge.acked from activity-service:', mergeState);
  console.log('E2E identity <-> activity flow PASSED.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
