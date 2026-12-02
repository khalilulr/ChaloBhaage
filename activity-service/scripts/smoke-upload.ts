import * as zlib from 'zlib';
import { generateSteadyRun } from '../src/domain/fixtures/synthetic-tracks';

const IDENTITY_URL = process.env['IDENTITY_URL'] ?? 'http://localhost:3001';
const ACTIVITY_URL = process.env['ACTIVITY_URL'] ?? 'http://localhost:3002';

interface GuestResponse {
  access_token?: string;
  data?: { access_token?: string };
}

interface UploadResponse {
  data?: { activity_id: string; status: string; estimated_coins: number };
  error?: unknown;
}

async function fetchGuestToken(): Promise<string> {
  const res = await fetch(`${IDENTITY_URL}/v1/guests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ device_id: `smoke-device-${Date.now()}` }),
  });
  const body = (await res.json()) as GuestResponse;
  const token = body.data?.access_token ?? body.access_token;
  if (!res.ok || !token) {
    throw new Error(`Failed to obtain guest token (${res.status}): ${JSON.stringify(body)}`);
  }
  return token;
}

function buildFreshTrack(pointsCount: number) {
  const base = generateSteadyRun(3_200, 300, 10).slice(0, pointsCount);
  const t0 = base[0].t;
  return base.map((p) => ({
    ...p,
    t: p.t - t0,
  }));
}

async function postActivity(
  token: string,
  clientRunId: string,
  payload: Record<string, unknown>,
  gzip: boolean,
): Promise<{ status: number; body: UploadResponse }> {
  const rawJson = Buffer.from(JSON.stringify(payload), 'utf-8');
  const wireBody = gzip ? zlib.gzipSync(rawJson) : rawJson;

  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'idempotency-key': clientRunId,
    'x-trace-id': `smoke-trace-${clientRunId}`,
  };
  if (gzip) {
    headers['content-encoding'] = 'gzip';
  }

  const res = await fetch(`${ACTIVITY_URL}/v1/activities`, {
    method: 'POST',
    headers,
    body: wireBody,
  });
  const body = (await res.json()) as UploadResponse;
  return { status: res.status, body };
}

async function main(): Promise<void> {
  const token = await fetchGuestToken();
  console.log(`Fetched guest token from ${IDENTITY_URL}/v1/guests`);

  const now = Date.now();
  const suffix = String(now).slice(-8);
  const track = buildFreshTrack(25);

  const runId = `smoke-run-${suffix}`;
  const runPayload = {
    client_run_id: runId,
    activity_type: 'run',
    started_at: new Date(now - 25 * 60_000).toISOString(),
    ended_at: new Date(now - 60_000).toISOString(),
    duration_s: 1400,
    reported_distance_m: 3200,
    device_model: 'SmokeTestPhone',
    app_version: '1.0.0',
    track,
  };

  const runRes = await postActivity(token, runId, runPayload, true);
  console.log('1. Run (gzip)       ->', runRes.status, JSON.stringify(runRes.body));
  if (runRes.status !== 202 || !runRes.body.data?.activity_id) {
    throw new Error(`Expected 202 for run upload, got ${runRes.status}`);
  }

  const walkId = `smoke-walk-${suffix}`;
  const walkPayload = {
    client_run_id: walkId,
    activity_type: 'walk',
    started_at: new Date(now - 60 * 60_000).toISOString(),
    ended_at: new Date(now - 35 * 60_000).toISOString(),
    duration_s: 1500,
    steps: 2900,
    track,
  };
  const walkRes = await postActivity(token, walkId, walkPayload, false);
  console.log('2. Walk (json)      ->', walkRes.status, JSON.stringify(walkRes.body));
  if (walkRes.status !== 202 || !walkRes.body.data?.activity_id) {
    throw new Error(`Expected 202 for walk upload, got ${walkRes.status}`);
  }

  const tmId = `smoke-tm-${suffix}`;
  const tmPayload = {
    client_run_id: tmId,
    activity_type: 'treadmill',
    started_at: new Date(now - 90 * 60_000).toISOString(),
    ended_at: new Date(now - 70 * 60_000).toISOString(),
    duration_s: 1200,
    distance_m: 3000,
    source: 'manual',
  };
  const tmRes = await postActivity(token, tmId, tmPayload, false);
  console.log('3. Treadmill (json) ->', tmRes.status, JSON.stringify(tmRes.body));
  if (tmRes.status !== 202 || !tmRes.body.data?.activity_id) {
    throw new Error(`Expected 202 for treadmill upload, got ${tmRes.status}`);
  }

  const replayRes = await postActivity(token, runId, runPayload, true);
  console.log('4. Run (replay)     ->', replayRes.status, JSON.stringify(replayRes.body));
  if (
    replayRes.status !== 200 ||
    replayRes.body.data?.activity_id !== runRes.body.data?.activity_id ||
    replayRes.body.data?.estimated_coins !== runRes.body.data?.estimated_coins
  ) {
    throw new Error(`Expected identical 200 replay, got ${replayRes.status}`);
  }

  console.log('Smoke test passed: all 4 requests returned expected statuses and bodies.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
