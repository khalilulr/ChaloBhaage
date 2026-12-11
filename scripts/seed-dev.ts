import * as fs from 'node:fs';
import * as path from 'node:path';

interface ServiceTarget {
  name: string;
  port: number;
}

const SERVICES: readonly ServiceTarget[] = [
  { name: 'identity-service', port: 3001 },
  { name: 'activity-service', port: 3002 },
  { name: 'verification-service', port: 3003 },
  { name: 'wallet-service', port: 3004 },
  { name: 'progression-service', port: 3005 },
  { name: 'room-service', port: 3006 },
  { name: 'share-service', port: 3007 },
  { name: 'subscription-service', port: 3008 },
  { name: 'config-service', port: 3009 },
  { name: 'notification-service', port: 3010 },
  { name: 'api-gateway', port: 3000 },
  { name: 'admin-service', port: 3011 },
];

const MAX_WAIT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 3000;
const REQUEST_TIMEOUT_MS = 3000;

function loadEnvDevFallback(): Record<string, string> {
  const scriptDir = process.argv[1]
    ? path.dirname(path.resolve(process.argv[1]))
    : path.resolve(process.cwd(), 'scripts');
  const envPath = path.resolve(scriptDir, '..', '.env.dev');
  const values: Record<string, string> = {};
  if (!fs.existsSync(envPath)) {
    return values;
  }

  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    const value = line.slice(eqIndex + 1).trim();
    values[key] = value;
  }
  return values;
}

function getEnvValue(name: string, fallbackMap: Record<string, string>): string {
  const direct = process.env[name];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  const fromFile = fallbackMap[name];
  if (typeof fromFile === 'string' && fromFile.trim().length > 0) {
    return fromFile.trim();
  }
  throw new Error(`Missing required configuration variable: ${name}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isServiceReady(service: ServiceTarget): Promise<boolean> {
  const url = `http://localhost:${service.port}/health/ready`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForAllServices(): Promise<void> {
  const pending = new Map<string, ServiceTarget>(SERVICES.map((svc) => [svc.name, svc]));
  const deadline = Date.now() + MAX_WAIT_MS;

  while (pending.size > 0) {
    const checks = Array.from(pending.values()).map(async (svc) => {
      const ok = await isServiceReady(svc);
      return { svc, ok };
    });

    const results = await Promise.all(checks);
    for (const { svc, ok } of results) {
      if (ok) {
        pending.delete(svc.name);
        console.log(`[READY] ${svc.name} (localhost:${svc.port}/health/ready)`);
      }
    }

    if (pending.size === 0) {
      return;
    }

    if (Date.now() >= deadline) {
      const missing = Array.from(pending.keys()).join(', ');
      throw new Error(`Timed out after 5m waiting for /health/ready on: ${missing}`);
    }

    await sleep(POLL_INTERVAL_MS);
  }
}

function unwrapData(body: unknown): Record<string, unknown> {
  if (body !== null && typeof body === 'object' && 'data' in body) {
    const inner = (body as { data: unknown }).data;
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      return inner as Record<string, unknown>;
    }
  }
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  throw new Error('Unexpected response payload format');
}

async function fetchJson(
  url: string,
  init: RequestInit,
  label: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`${label} failed with HTTP ${res.status}`);
  }
  const parsed = (await res.json()) as unknown;
  return unwrapData(parsed);
}

async function main(): Promise<void> {
  const fallbackEnv = loadEnvDevFallback();
  const adminEmail = getEnvValue('SEED_ADMIN_EMAIL', fallbackEnv);
  const adminPassword = getEnvValue('SEED_ADMIN_PASSWORD', fallbackEnv);

  await waitForAllServices();

  const loginData = await fetchJson(
    'http://localhost:3011/admin-api/auth/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    },
    'Admin login (POST /admin-api/auth/login)',
  );

  const accessToken = loginData['access_token'];
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new Error('Admin login succeeded but response omitted access_token');
  }
  console.log('[OK] Admin login succeeded (POST http://localhost:3011/admin-api/auth/login)');

  const meData = await fetchJson(
    'http://localhost:3011/admin-api/me',
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    },
    'Admin profile check (GET /admin-api/me)',
  );

  if (meData['role'] !== 'super_admin') {
    throw new Error(`Expected seeded admin role "super_admin", got "${String(meData['role'])}"`);
  }
  console.log('[OK] Admin /admin-api/me confirmed role=super_admin');

  const versionsData = await fetchJson(
    'http://localhost:3011/admin-api/config/versions',
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    },
    'Admin config versions check (GET /admin-api/config/versions)',
  );

  const items = versionsData['items'];
  const hasVersionOne =
    Array.isArray(items) &&
    items.some(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        (entry as Record<string, unknown>)['version'] === 1,
    );
  if (!hasVersionOne) {
    throw new Error('Config version 1 not found in /admin-api/config/versions');
  }
  console.log('[OK] Config version 1 present via admin-service (/admin-api/config/versions)');

  const publicConfigData = await fetchJson(
    'http://localhost:3000/v1/config',
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
    'Gateway public config check (GET /v1/config)',
  );

  if (publicConfigData['version'] !== 1) {
    throw new Error(
      `Expected active public config version 1 via gateway, got "${String(publicConfigData['version'])}"`,
    );
  }
  console.log('[OK] Active config version 1 served via api-gateway (GET /v1/config)');
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[FAIL] ${message}`);
  process.exit(1);
});
