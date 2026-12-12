import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import WebSocket from 'ws';

export interface DevConfig {
  gatewayUrl: string;
  adminUrl: string;
  activityInternalUrl: string;
  walletInternalUrl: string;
  seedAdminEmail: string;
  seedAdminPassword: string;
  activityInternalToken: string;
  walletInternalToken: string;
}

export interface RiskConfigSummary {
  highFrom: number;
  maxSpeedMs: number;
  maxAccelMs2: number;
  vehicleMinAvgMs: number;
  vehicleMaxSpeedCv: number;
  vehicleMinDistanceM: number;
  vehicleWindowS: number;
  minMovingSpeedMs: number;
  minLateralNoiseM: number;
  maxStraightness: number;
  suspiciousLimit: number;
  fingerprintGridM: number;
  fingerprintSamplePoints: number;
  fingerprintDpToleranceM: number;
}

export interface ApiCallResult {
  status: number;
  headers: Headers;
  body: unknown;
  rawText: string;
}

export interface LastRequestMeta {
  method: string;
  url: string;
  bodySummary: string;
}

export interface LastResponseMeta {
  status: number;
  bodySummary: string;
}

export interface TrackPoint {
  lat: number;
  lng: number;
  t: number;
  acc: number;
  alt: number;
}

export interface ActivityUploadPayload {
  client_run_id: string;
  activity_type: 'run' | 'walk' | 'treadmill';
  started_at: string;
  ended_at: string;
  duration_s: number;
  reported_distance_m: number;
  device_model: string;
  app_version: string;
  mock_location: boolean;
  track: TrackPoint[];
}

export interface WsCollector {
  messages: Array<Record<string, unknown>>;
  waitForMessage: (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
    label?: string,
  ) => Promise<Record<string, unknown>>;
  sendJson: (payload: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

let lastRequest: LastRequestMeta | null = null;
let lastResponse: LastResponseMeta | null = null;

export function getLastRequestMeta(): LastRequestMeta | null {
  return lastRequest;
}

export function getLastResponseMeta(): LastResponseMeta | null {
  return lastResponse;
}

function getRepoRoot(): string {
  const scriptDir = process.argv[1]
    ? path.dirname(path.resolve(process.argv[1]))
    : path.resolve(process.cwd(), 'scripts');
  return path.resolve(scriptDir, '..');
}

export function loadEnvDev(): Record<string, string> {
  const envPath = path.join(getRepoRoot(), '.env.dev');
  const map: Record<string, string> = {};
  if (!fs.existsSync(envPath)) {
    return map;
  }
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    map[key] = val;
  }
  return map;
}

function readEnvOrFile(name: string, fileEnv: Record<string, string>, fallback?: string): string {
  const direct = process.env[name];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  const fromFile = fileEnv[name];
  if (typeof fromFile === 'string' && fromFile.trim().length > 0) {
    return fromFile.trim();
  }
  if (fallback !== undefined) {
    return fallback;
  }
  throw new Error(`Missing required dev config key: ${name}`);
}

export function loadDevConfig(): DevConfig {
  const fileEnv = loadEnvDev();
  return {
    gatewayUrl: readEnvOrFile('PUBLIC_BASE_URL', fileEnv, 'http://localhost:3000').replace(/\/+$/, ''),
    adminUrl: readEnvOrFile('ADMIN_BASE_URL', fileEnv, 'http://localhost:3011').replace(/\/+$/, ''),
    activityInternalUrl: 'http://localhost:3002',
    walletInternalUrl: 'http://localhost:3004',
    seedAdminEmail: readEnvOrFile('SEED_ADMIN_EMAIL', fileEnv),
    seedAdminPassword: readEnvOrFile('SEED_ADMIN_PASSWORD', fileEnv),
    activityInternalToken: readEnvOrFile('ACTIVITY_INTERNAL_API_TOKEN', fileEnv),
    walletInternalToken: readEnvOrFile('WALLET_INTERNAL_API_TOKEN', fileEnv),
  };
}

export function loadRiskConfig(): RiskConfigSummary {
  const riskPath = path.join(getRepoRoot(), 'verification-service', 'config', 'risk-config.json');
  const raw = JSON.parse(fs.readFileSync(riskPath, 'utf8')) as Record<string, unknown>;
  const levels = (raw['levels'] ?? {}) as Record<string, unknown>;
  const vehicle = (raw['vehicle'] ?? {}) as Record<string, unknown>;
  const detectorParams = (raw['detector_params'] ?? {}) as Record<string, unknown>;
  return {
    highFrom: Number(levels['high_from'] ?? 60),
    maxSpeedMs: Number(raw['max_speed_ms'] ?? 12),
    maxAccelMs2: Number(raw['max_accel_ms2'] ?? 2.5),
    vehicleMinAvgMs: Number(vehicle['min_avg_ms'] ?? 5.5),
    vehicleMaxSpeedCv: Number(vehicle['max_speed_cv'] ?? 0.08),
    vehicleMinDistanceM: Number(vehicle['min_distance_m'] ?? 3000),
    vehicleWindowS: Number(detectorParams['vehicle_window_s'] ?? 60),
    minMovingSpeedMs: Number(detectorParams['min_moving_speed_ms'] ?? 1.5),
    minLateralNoiseM: Number(raw['min_lateral_noise_m'] ?? 0.3),
    maxStraightness: Number(raw['max_straightness'] ?? 0.995),
    suspiciousLimit: Number(raw['suspicious_limit'] ?? 2),
    fingerprintGridM: Number(detectorParams['fingerprint_grid_m'] ?? 5),
    fingerprintSamplePoints: Number(detectorParams['fingerprint_sample_points'] ?? 40),
    fingerprintDpToleranceM: Number(detectorParams['fingerprint_dp_tolerance_m'] ?? 15),
  };
}

export function uniqueTag(prefix: string): string {
  const rnd = crypto.randomBytes(4).toString('hex');
  return `${prefix}-${Date.now()}-${rnd}`;
}

export function sanitizeBodyForLog(body: unknown): string {
  if (body === undefined || body === null) return '';
  if (Buffer.isBuffer(body)) return `<gzip ${body.length} bytes>`;
  if (typeof body !== 'object') return String(body);

  const clone: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const lower = k.toLowerCase();
    if (lower.includes('password') || lower.includes('token') || lower.includes('secret')) {
      clone[k] = '<redacted>';
    } else if (k === 'track' && Array.isArray(v)) {
      clone[k] = `<${v.length} points>`;
    } else {
      clone[k] = v;
    }
  }
  return JSON.stringify(clone);
}

export async function api(
  method: string,
  url: string,
  options: {
    headers?: Record<string, string>;
    json?: unknown;
    rawBody?: Buffer;
    timeoutMs?: number;
  } = {},
): Promise<ApiCallResult> {
  const reqHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers ?? {}),
  };

  let fetchBody: string | Buffer | undefined;
  let bodySummary = '';

  if (options.rawBody !== undefined) {
    fetchBody = options.rawBody;
    bodySummary = sanitizeBodyForLog(options.rawBody);
  } else if (options.json !== undefined) {
    if (!reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    fetchBody = JSON.stringify(options.json);
    bodySummary = sanitizeBodyForLog(options.json);
  }

  lastRequest = { method, url, bodySummary };
  lastResponse = null;

  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: fetchBody,
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });

  const rawText = await res.text();
  let parsed: unknown = rawText;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = rawText;
    }
  } else {
    parsed = null;
  }

  lastResponse = {
    status: res.status,
    bodySummary:
      typeof parsed === 'object' && parsed !== null
        ? sanitizeBodyForLog(
            'data' in parsed &&
              typeof (parsed as Record<string, unknown>)['data'] === 'object' &&
              (parsed as Record<string, unknown>)['data'] !== null
              ? {
                  ...parsed,
                  data: JSON.parse(
                    sanitizeBodyForLog((parsed as Record<string, unknown>)['data']) || '{}',
                  ),
                }
              : parsed,
          )
        : rawText.slice(0, 500),
  };

  return {
    status: res.status,
    headers: res.headers,
    body: parsed,
    rawText,
  };
}

export function unwrapEnvelope(body: unknown): Record<string, unknown> {
  if (body !== null && typeof body === 'object' && 'data' in body) {
    const inner = (body as { data: unknown }).data;
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      return inner as Record<string, unknown>;
    }
  }
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  throw new Error(`Expected object response body, got ${typeof body}`);
}

export function extractErrorCode(body: unknown): string | null {
  if (body !== null && typeof body === 'object' && 'error' in body) {
    const errObj = (body as { error: unknown }).error;
    if (errObj !== null && typeof errObj === 'object' && 'code' in errObj) {
      const code = (errObj as { code: unknown }).code;
      return typeof code === 'string' ? code : null;
    }
  }
  return null;
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid JWT structure');
  }
  const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
  return JSON.parse(payloadJson) as Record<string, unknown>;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 90_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;

  while (true) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined && value !== false) {
        return value;
      }
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }

    if (Date.now() >= deadline) {
      const detail = lastErr instanceof Error ? ` (last error: ${lastErr.message})` : '';
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}${detail}`);
    }

    await sleep(2000);
  }
}

export async function loginAdmin(
  cfg: DevConfig,
): Promise<{ accessToken: string; admin: Record<string, unknown> }> {
  const res = await api('POST', `${cfg.adminUrl}/admin-api/auth/login`, {
    json: {
      email: cfg.seedAdminEmail,
      password: cfg.seedAdminPassword,
    },
  });
  if (res.status !== 200) {
    throw new Error(`Admin login failed with HTTP ${res.status}: ${res.rawText}`);
  }
  const data = unwrapEnvelope(res.body);
  const accessToken = data['access_token'];
  const admin = data['admin'];
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new Error('Admin login missing access_token');
  }
  return {
    accessToken,
    admin: (admin && typeof admin === 'object' ? admin : {}) as Record<string, unknown>,
  };
}

export function gzipActivityPayload(payload: ActivityUploadPayload): Buffer {
  return zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
}

export async function uploadGzippedActivity(
  gatewayUrl: string,
  bearerToken: string,
  payload: ActivityUploadPayload,
): Promise<ApiCallResult> {
  const gz = gzipActivityPayload(payload);
  return api('POST', `${gatewayUrl}/v1/activities`, {
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Idempotency-Key': payload.client_run_id,
    },
    rawBody: gz,
  });
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const r = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function totalTrackDistance(points: readonly TrackPoint[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineMeters(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  }
  return total;
}

function deriveRunSeedParams(clientRunId: string): {
  prngSeed: number;
  offsetNorthM: number;
  offsetEastM: number;
  bearingOffsetRad: number;
  timeJitterMs: number;
} {
  const digest = crypto.createHash('sha256').update(clientRunId).digest();
  const prngSeed = digest.readUInt32LE(0);
  const offsetNorthM = (digest.readUInt32LE(4) / 4294967296 - 0.5) * 1600;
  const offsetEastM = (digest.readUInt32LE(8) / 4294967296 - 0.5) * 1600;
  const bearingOffsetRad = (digest.readUInt32LE(12) / 4294967296) * 2 * Math.PI;
  const timeJitterMs = (digest.readUInt32LE(16) % 50) * 1000;
  return { prngSeed, offsetNorthM, offsetEastM, bearingOffsetRad, timeJitterMs };
}

function buildTimeWindow(
  slotIndex: number,
  durationS: number,
  timeJitterMs = 0,
): { startedAt: string; endedAt: string } {
  // Space historical windows by 2 hours per slot inside the 14-day age limit so runs never overlap.
  const endMs = Date.now() - (10 + slotIndex * 120) * 60_000 - timeJitterMs;
  const startMs = endMs - durationS * 1000;
  return {
    startedAt: new Date(startMs).toISOString(),
    endedAt: new Date(endMs).toISOString(),
  };
}

function buildCurvedJitterTrack(params: {
  targetDistanceM: number;
  paceSPerKm: number;
  slotIndex: number;
  clientRunId: string;
}): { track: TrackPoint[]; computedDistanceM: number; durationS: number } {
  const durationS = Math.max(40, Math.round((params.targetDistanceM / 1000) * params.paceSPerKm));
  const avgSpeedMs = params.targetDistanceM / durationS;
  const runParams = deriveRunSeedParams(params.clientRunId);
  const rng = mulberry32(runParams.prngSeed);

  // Combine per-slot base shift with unique per-run offset (~±800 m) and random bearing.
  const metersPerDegLat = 111_132;
  const baseLat = 28.6139 + params.slotIndex * 0.007 + runParams.offsetNorthM / metersPerDegLat;
  const metersPerDegLng = 111_320 * Math.cos((baseLat * Math.PI) / 180);
  const baseLng = 77.209 + params.slotIndex * 0.007 + runParams.offsetEastM / metersPerDegLng;

  // Smooth pace profile with two slower stretches so 60s-window speed CV clears max_speed_cv (0.08) by >2x.
  const mults: number[] = [0];
  let sumMult = 0;
  for (let t = 1; t <= durationS; t++) {
    const p = t / durationS;
    const slowStretch1 = 0.74 * Math.exp(-((p - 0.28) ** 2) / (2 * 0.11 ** 2));
    const slowStretch2 = 0.74 * 0.92 * Math.exp(-((p - 0.72) ** 2) / (2 * 0.11 ** 2));
    const wave = 0.16 * Math.sin(p * 6 * Math.PI);
    const mult = Math.max(0.35, 1.35 - slowStretch1 - slowStretch2 + wave);
    mults.push(mult);
    sumMult += mult;
  }

  // Compensate for path lengthening from independent ±2.05m sideways GPS noise so computed distance lands near targetDistanceM.
  const pathLengthM = avgSpeedMs * 0.85 * durationS;
  const multScale = sumMult > 0 ? pathLengthM / sumMult : avgSpeedMs;

  // Large-radius ~310-degree loop rotated by unique bearing so straightness_ratio is ~0.13 and hashes stay unique.
  const loopRadiusM = Math.max(220, pathLengthM / (1.72 * Math.PI));
  const cosB = Math.cos(runParams.bearingOffsetRad);
  const sinB = Math.sin(runParams.bearingOffsetRad);

  const track: TrackPoint[] = [];
  let arcM = 0;

  for (let t = 0; t <= durationS; t++) {
    if (t > 0) {
      arcM += mults[t] * multScale;
    }

    const theta = arcM / loopRadiusM;
    const localNorthM = loopRadiusM * Math.sin(theta);
    const localEastM = loopRadiusM * (1 - Math.cos(theta));

    // Normal vector perpendicular to tangent (-sin(theta), cos(theta)) in local (north, east).
    const localNormalN = -Math.sin(theta);
    const localNormalE = Math.cos(theta);

    const lateralOffsetM = (rng() * 2 - 1) * 2.05;
    const noisyLocalN = localNorthM + lateralOffsetM * localNormalN;
    const noisyLocalE = localEastM + lateralOffsetM * localNormalE;

    const northM = noisyLocalN * cosB - noisyLocalE * sinB;
    const eastM = noisyLocalN * sinB + noisyLocalE * cosB;

    track.push({
      lat: Number((baseLat + northM / metersPerDegLat).toFixed(7)),
      lng: Number((baseLng + eastM / metersPerDegLng).toFixed(7)),
      t,
      acc: Number((3 + rng() * 3).toFixed(1)),
      alt: Number((215 + Math.sin(t / 40) * 3).toFixed(1)),
    });
  }

  return {
    track,
    computedDistanceM: Math.round(totalTrackDistance(track)),
    durationS,
  };
}

export function buildHonestRunPayload(
  slotIndex: number,
  overrideClientRunId?: string,
): ActivityUploadPayload {
  // 5.2 km at ~5:30/km (330 s/km) with unique start/bearing/seed and independent perpendicular GPS noise
  const clientRunId = overrideClientRunId ?? uniqueTag(`honest-${slotIndex}`);
  const runParams = deriveRunSeedParams(clientRunId);
  const generated = buildCurvedJitterTrack({
    targetDistanceM: 5200,
    paceSPerKm: 330,
    slotIndex,
    clientRunId,
  });
  const { startedAt, endedAt } = buildTimeWindow(
    slotIndex,
    generated.durationS,
    runParams.timeJitterMs,
  );
  return {
    client_run_id: clientRunId,
    activity_type: 'run',
    started_at: startedAt,
    ended_at: endedAt,
    duration_s: generated.durationS,
    reported_distance_m: generated.computedDistanceM,
    device_model: 'Pixel 8',
    app_version: '1.4.0',
    mock_location: false,
    track: generated.track,
  };
}

export function buildCheatTrackPayload(
  slotIndex: number,
  riskCfg?: RiskConfigSummary,
  overrideClientRunId?: string,
): ActivityUploadPayload {
  // Constant 6 m/s on a straight line for 4 km with unique per-run start/bearing/time and zero noise
  const clientRunId = overrideClientRunId ?? uniqueTag(`cheat-${slotIndex}`);
  const runParams = deriveRunSeedParams(clientRunId);
  const speedMs = Math.max(6, (riskCfg?.vehicleMinAvgMs ?? 5.5) + 0.5);
  const targetDistanceM = Math.max(4000, (riskCfg?.vehicleMinDistanceM ?? 3000) + 1000);
  const durationS = Math.ceil(targetDistanceM / speedMs);

  const metersPerDegLat = 111_132;
  const baseLat = 28.5 + slotIndex * 0.011 + runParams.offsetNorthM / metersPerDegLat;
  const metersPerDegLng = 111_320 * Math.cos((baseLat * Math.PI) / 180);
  const baseLng = 77.1 + slotIndex * 0.011 + runParams.offsetEastM / metersPerDegLng;

  const dirNorth = Math.cos(runParams.bearingOffsetRad);
  const dirEast = Math.sin(runParams.bearingOffsetRad);

  const track: TrackPoint[] = [];
  for (let t = 0; t <= durationS; t++) {
    const dist = t * speedMs;
    track.push({
      lat: Number((baseLat + (dist * dirNorth) / metersPerDegLat).toFixed(7)),
      lng: Number((baseLng + (dist * dirEast) / metersPerDegLng).toFixed(7)),
      t,
      acc: 5,
      alt: 210,
    });
  }

  const computedDistanceM = Math.round(totalTrackDistance(track));
  const { startedAt, endedAt } = buildTimeWindow(slotIndex, durationS, runParams.timeJitterMs);

  return {
    client_run_id: clientRunId,
    activity_type: 'run',
    started_at: startedAt,
    ended_at: endedAt,
    duration_s: durationS,
    reported_distance_m: computedDistanceM,
    device_model: 'Pixel 8',
    app_version: '1.4.0',
    mock_location: false,
    track,
  };
}

export function buildLevelTargetRunPayload(
  targetDistanceM: number,
  maxTimeS: number,
  slotIndex: number,
  overrideClientRunId?: string,
): ActivityUploadPayload {
  // Exceed target distance by 4% and finish well under max_time_s while staying slower than elite/vehicle speeds
  const clientRunId = overrideClientRunId ?? uniqueTag(`level-${slotIndex}`);
  const runParams = deriveRunSeedParams(clientRunId);
  const runDistanceM = Math.max(300, Math.round(targetDistanceM * 1.04));
  const requiredPaceSPerKm = maxTimeS / (targetDistanceM / 1000);
  const safeFastPace = Math.max(240, Math.min(330, Math.floor(requiredPaceSPerKm * 0.8)));

  const generated = buildCurvedJitterTrack({
    targetDistanceM: runDistanceM,
    paceSPerKm: safeFastPace,
    slotIndex,
    clientRunId,
  });
  const { startedAt, endedAt } = buildTimeWindow(
    slotIndex,
    generated.durationS,
    runParams.timeJitterMs,
  );

  return {
    client_run_id: clientRunId,
    activity_type: 'run',
    started_at: startedAt,
    ended_at: endedAt,
    duration_s: generated.durationS,
    reported_distance_m: generated.computedDistanceM,
    device_model: 'Pixel 8',
    app_version: '1.4.0',
    mock_location: false,
    track: generated.track,
  };
}

export function connectRoomWs(gatewayUrl: string, roomId: string, token: string): Promise<WsCollector> {
  const wsBase = gatewayUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const url = `${wsBase}/rooms/${encodeURIComponent(roomId)}?token=${encodeURIComponent(token)}`;

  return new Promise<WsCollector>((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];

    let opened = false;

    ws.on('open', () => {
      opened = true;
      resolve({
        messages,
        waitForMessage(predicate, timeoutMs = 30_000, label = 'WS message') {
          const existing = messages.find(predicate);
          if (existing) {
            return Promise.resolve(existing);
          }
          return new Promise<Record<string, unknown>>((resMsg, rejMsg) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
              if (idx >= 0) waiters.splice(idx, 1);
              rejMsg(new Error(`Timed out waiting for ${label}`));
            }, timeoutMs);
            const wrappedResolve = (msg: Record<string, unknown>) => {
              clearTimeout(timer);
              resMsg(msg);
            };
            waiters.push({ predicate, resolve: wrappedResolve });
          });
        },
        sendJson(payload) {
          ws.send(JSON.stringify(payload));
        },
        close() {
          return new Promise<void>((resClose) => {
            if (ws.readyState === WebSocket.CLOSED) {
              resClose();
              return;
            }
            ws.once('close', () => resClose());
            ws.close(1000, 'Done');
          });
        },
      });
    });

    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const msg = parsed as Record<string, unknown>;
          messages.push(msg);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].predicate(msg)) {
              const w = waiters[i];
              waiters.splice(i, 1);
              w.resolve(msg);
            }
          }
        }
      } catch {
        // Ignore non-JSON frames
      }
    });

    ws.on('error', (err) => {
      if (!opened) {
        reject(err);
      }
    });
  });
}

export interface TrackRiskMetrics {
  distanceM: number;
  avgPaceSPerKm: number | null;
  lateralNoiseMedianM: number | null;
  vehicleWindowAvgMs: number | null;
  vehicleWindowSpeedCv: number | null;
  straightnessRatio: number | null;
  maxSpeedJumpMs: number;
}

function perpendicularDistanceM(point: TrackPoint, lineStart: TrackPoint, lineEnd: TrackPoint): number {
  const degToRad = Math.PI / 180;
  const metersPerDegLat = 111_320;
  const scaleLng = metersPerDegLat * Math.cos(((lineStart.lat + lineEnd.lat) / 2) * degToRad);
  const px = (point.lng - lineStart.lng) * scaleLng;
  const py = (point.lat - lineStart.lat) * metersPerDegLat;
  const ex = (lineEnd.lng - lineStart.lng) * scaleLng;
  const ey = (lineEnd.lat - lineStart.lat) * metersPerDegLat;
  const lenSq = ex * ex + ey * ey;
  if (lenSq === 0) return Math.hypot(px, py);
  return Math.abs(px * ey - py * ex) / Math.sqrt(lenSq);
}

export function computeTrackRiskMetrics(
  points: readonly TrackPoint[],
  riskCfg: RiskConfigSummary,
): TrackRiskMetrics {
  const cumDist: number[] = [0];
  for (let i = 1; i < points.length; i++) {
    cumDist.push(
      cumDist[i - 1] +
        haversineMeters(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng),
    );
  }
  const distanceM = cumDist[cumDist.length - 1] ?? 0;
  const durationS =
    points.length >= 2 ? Math.max(0, points[points.length - 1].t - points[0].t) : 0;
  const avgPaceSPerKm =
    distanceM > 0 && durationS > 0 ? Math.round(durationS / (distanceM / 1000)) : null;

  const devs: number[] = [];
  for (let i = 1; i < points.length - 1; i++) {
    const dt = points[i + 1].t - points[i - 1].t;
    if (dt <= 0) continue;
    const chord = haversineMeters(points[i - 1].lat, points[i - 1].lng, points[i + 1].lat, points[i + 1].lng);
    if (chord <= 0 || chord / dt < riskCfg.minMovingSpeedMs) continue;
    devs.push(perpendicularDistanceM(points[i], points[i - 1], points[i + 1]));
  }
  devs.sort((a, b) => a - b);
  const mid = Math.floor(devs.length / 2);
  const lateralNoiseMedianM =
    devs.length < 3
      ? null
      : Math.round((devs.length % 2 === 1 ? devs[mid] : (devs[mid - 1] + devs[mid]) / 2) * 1000) /
        1000;

  const windowSpeeds: number[] = [];
  let right = 0;
  for (let left = 0; left < points.length - 1; left++) {
    if (right < left + 1) right = left + 1;
    while (right < points.length && points[right].t - points[left].t < riskCfg.vehicleWindowS) {
      right++;
    }
    if (right >= points.length) break;
    const span = points[right].t - points[left].t;
    if (span > 0) windowSpeeds.push((cumDist[right] - cumDist[left]) / span);
  }
  let vehicleWindowAvgMs: number | null = null;
  let vehicleWindowSpeedCv: number | null = null;
  if (windowSpeeds.length >= 2) {
    const mean = windowSpeeds.reduce((s, v) => s + v, 0) / windowSpeeds.length;
    const variance = windowSpeeds.reduce((s, v) => s + (v - mean) ** 2, 0) / windowSpeeds.length;
    vehicleWindowAvgMs = Math.round(mean * 100) / 100;
    vehicleWindowSpeedCv = mean > 0 ? Math.round((Math.sqrt(variance) / mean) * 10000) / 10000 : null;
  }

  const straightnessRatio =
    points.length >= 2 && distanceM > 0
      ? Math.round(
          (haversineMeters(
            points[0].lat,
            points[0].lng,
            points[points.length - 1].lat,
            points[points.length - 1].lng,
          ) /
            distanceM) *
            10000,
        ) / 10000
      : null;

  const bSpd: number[] = [];
  let bStartIdx = 0;
  for (let i = 1; i < points.length; i++) {
    const bSpan = points[i].t - points[bStartIdx].t;
    if (bSpan >= 5) {
      bSpd.push((cumDist[i] - cumDist[bStartIdx]) / bSpan);
      bStartIdx = i;
    }
  }
  let maxSpeedJumpMs = 0;
  for (let i = 1; i < bSpd.length; i++) {
    maxSpeedJumpMs = Math.max(maxSpeedJumpMs, Math.abs(bSpd[i] - bSpd[i - 1]));
  }

  return {
    distanceM: Math.round(distanceM),
    avgPaceSPerKm,
    lateralNoiseMedianM,
    vehicleWindowAvgMs,
    vehicleWindowSpeedCv,
    straightnessRatio,
    maxSpeedJumpMs: Math.round(maxSpeedJumpMs * 100) / 100,
  };
}

function dpRecursive(points: readonly TrackPoint[], toleranceM: number): TrackPoint[] {
  if (points.length <= 2) return points.slice();
  let maxDist = -1;
  let splitIdx = 0;
  const first = points[0];
  const last = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDistanceM(points[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }
  if (maxDist <= toleranceM) return [first, last];
  const left = dpRecursive(points.slice(0, splitIdx + 1), toleranceM);
  const right = dpRecursive(points.slice(splitIdx), toleranceM);
  return [...left.slice(0, -1), ...right];
}

export function computeTrackFingerprintHash(
  points: readonly TrackPoint[],
  cfg: RiskConfigSummary,
): string {
  if (points.length < 2) return '';
  let simplified = dpRecursive(points, cfg.fingerprintDpToleranceM);
  let tol = cfg.fingerprintDpToleranceM;
  while (simplified.length > 500 && tol < 5000) {
    tol *= 1.5;
    simplified = dpRecursive(simplified, tol);
  }

  const cumDist: number[] = [0];
  for (let i = 1; i < simplified.length; i++) {
    cumDist.push(
      cumDist[i - 1] +
        haversineMeters(
          simplified[i - 1].lat,
          simplified[i - 1].lng,
          simplified[i].lat,
          simplified[i].lng,
        ),
    );
  }
  const totalDist = cumDist[cumDist.length - 1];
  const sampleCount = cfg.fingerprintSamplePoints;
  const resampled: Array<{ lat: number; lng: number }> = [];
  if (totalDist === 0 || sampleCount <= 1) {
    for (let s = 0; s < sampleCount; s++) {
      resampled.push({ lat: simplified[0].lat, lng: simplified[0].lng });
    }
  } else {
    let segIdx = 0;
    for (let s = 0; s < sampleCount; s++) {
      const target = (totalDist * s) / (sampleCount - 1);
      while (segIdx < cumDist.length - 2 && cumDist[segIdx + 1] < target) segIdx++;
      const span = cumDist[segIdx + 1] - cumDist[segIdx];
      const frac = span > 0 ? (target - cumDist[segIdx]) / span : 0;
      const p0 = simplified[segIdx];
      const p1 = simplified[segIdx + 1];
      resampled.push({
        lat: p0.lat + (p1.lat - p0.lat) * frac,
        lng: p0.lng + (p1.lng - p0.lng) * frac,
      });
    }
  }

  const metersPerDegLat = 111_320;
  const degToRad = Math.PI / 180;
  const gridM = cfg.fingerprintGridM;
  const cells = resampled.map((pt) => {
    const cy = Math.round((pt.lat * metersPerDegLat) / gridM);
    const cx = Math.round((pt.lng * metersPerDegLat * Math.cos(pt.lat * degToRad)) / gridM);
    return `${cy},${cx}`;
  });
  return crypto.createHash('sha256').update(cells.join(';')).digest('hex');
}

export function assertGeneratedTracksPassRiskThresholds(
  cfg: RiskConfigSummary = loadRiskConfig(),
  seedCount = 200,
): { honest: TrackRiskMetrics; cheat: TrackRiskMetrics; checkedSeeds: number } {
  const honestHashes = new Set<string>();
  const cheatHashes = new Set<string>();
  let sampleHonest!: TrackRiskMetrics;
  let sampleCheat!: TrackRiskMetrics;

  const minLatWithMargin = cfg.minLateralNoiseM * 2;
  const minCvWithMargin = cfg.vehicleMaxSpeedCv * 2;
  const maxStraightWithMargin = Math.min(cfg.maxStraightness / 2, 1 - 2 * (1 - cfg.maxStraightness));

  for (let i = 0; i < seedCount; i++) {
    const honestPayload = buildHonestRunPayload(1, `honest-seed-${i}-${1700000000000 + i * 13}`);
    const honest = computeTrackRiskMetrics(honestPayload.track, cfg);
    const honestHash = computeTrackFingerprintHash(honestPayload.track, cfg);

    if (honest.lateralNoiseMedianM === null || honest.lateralNoiseMedianM < minLatWithMargin) {
      throw new Error(
        `Seed ${i} honest SMOOTH_TRACK margin fail: lateralNoiseMedianM=${String(honest.lateralNoiseMedianM)} < ${minLatWithMargin}`,
      );
    }
    if (
      honest.vehicleWindowSpeedCv === null ||
      honest.vehicleWindowSpeedCv < minCvWithMargin
    ) {
      throw new Error(
        `Seed ${i} honest speed CV margin fail: cv=${String(honest.vehicleWindowSpeedCv)} < ${minCvWithMargin}`,
      );
    }
    if (honest.straightnessRatio === null || honest.straightnessRatio > maxStraightWithMargin) {
      throw new Error(
        `Seed ${i} honest STRAIGHT_LINE margin fail: straightness=${String(honest.straightnessRatio)} > ${maxStraightWithMargin}`,
      );
    }
    if (honest.maxSpeedJumpMs > cfg.maxAccelMs2) {
      throw new Error(
        `Seed ${i} honest triggers SPEED_JUMP: maxSpeedJumpMs=${honest.maxSpeedJumpMs} > ${cfg.maxAccelMs2}`,
      );
    }
    if (!honestHash || honestHashes.has(honestHash)) {
      throw new Error(`Seed ${i} produced duplicate honest track hash: ${honestHash}`);
    }
    honestHashes.add(honestHash);
    if (i === 0) sampleHonest = honest;

    const cheatPayload = buildCheatTrackPayload(2, cfg, `cheat-seed-${i}-${1700000000000 + i * 17}`);
    const cheat = computeTrackRiskMetrics(cheatPayload.track, cfg);
    const cheatHash = computeTrackFingerprintHash(cheatPayload.track, cfg);

    if (cheat.lateralNoiseMedianM === null || cheat.lateralNoiseMedianM >= cfg.minLateralNoiseM) {
      throw new Error(
        `Seed ${i} cheat unexpectedly cleared SMOOTH_TRACK: lateralNoiseMedianM=${String(cheat.lateralNoiseMedianM)}`,
      );
    }
    if (
      cheat.vehicleWindowSpeedCv === null ||
      cheat.vehicleWindowSpeedCv > cfg.vehicleMaxSpeedCv ||
      cheat.vehicleWindowAvgMs === null ||
      cheat.vehicleWindowAvgMs < cfg.vehicleMinAvgMs
    ) {
      throw new Error(
        `Seed ${i} cheat failed to trigger VEHICLE_PATTERN: avg=${String(cheat.vehicleWindowAvgMs)}, cv=${String(cheat.vehicleWindowSpeedCv)}`,
      );
    }
    if (cheat.straightnessRatio === null || cheat.straightnessRatio <= cfg.maxStraightness) {
      throw new Error(
        `Seed ${i} cheat failed to trigger STRAIGHT_LINE: straightness=${String(cheat.straightnessRatio)}`,
      );
    }
    if (!cheatHash || cheatHashes.has(cheatHash)) {
      throw new Error(`Seed ${i} produced duplicate cheat track hash: ${cheatHash}`);
    }
    cheatHashes.add(cheatHash);
    if (i === 0) sampleCheat = cheat;
  }

  return { honest: sampleHonest, cheat: sampleCheat, checkedSeeds: seedCount };
}
