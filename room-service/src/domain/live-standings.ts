import { colorKeyForColor, extractInitial } from './member-rules';
import { formatUiTarget } from './room-config';
import { RoomMode, RoomStatus } from './types';

export type EnrichedRunnerStatus = 'active' | 'disconnected' | 'left' | 'finished';

export interface EnrichedRunnerInput {
  runner_id: string;
  display_name: string;
  color: string;
  distance_m: number;
  finish_s: number | null;
  left_at: string | Date | null;
  connected: boolean;
}

export interface EnrichedRunnerStanding {
  runner_id: string;
  display_name: string;
  initial: string;
  color_key: string;
  rank: number;
  progress_pct: number;
  distance_m: number;
  gap_to_me_m: number;
  status: EnrichedRunnerStatus;
  finished_at_ms: number | null;
}

export interface EnrichedStandingsRaceMeta {
  type: RoomMode;
  target: number;
  unit: 'km' | 'min';
  status: RoomStatus;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clampPct(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return round2(Math.min(100, Math.max(0, raw)));
}

export function computeProgressPct(params: {
  mode: RoomMode;
  targetValue: number;
  distanceM: number;
  finished: boolean;
  goAtMs: number | null;
  serverNowMs: number;
}): number {
  if (params.mode === 'distance') {
    if (params.finished) return 100;
    return clampPct((params.distanceM / Math.max(1, params.targetValue)) * 100);
  }
  const elapsedS =
    params.goAtMs !== null ? Math.max(0, (params.serverNowMs - params.goAtMs) / 1000) : 0;
  return clampPct((elapsedS / Math.max(1, params.targetValue)) * 100);
}

export function buildEnrichedRunners(params: {
  mode: RoomMode;
  targetValue: number;
  goAtMs: number | null;
  serverNowMs: number;
  runners: EnrichedRunnerInput[];
}): EnrichedRunnerStanding[] {
  const { mode, targetValue, goAtMs, serverNowMs } = params;

  interface Decorated {
    runner_id: string;
    display_name: string;
    initial: string;
    color_key: string;
    status: EnrichedRunnerStatus;
    distance_m: number;
    finish_s: number | null;
    progress_pct: number;
    finished_at_ms: number | null;
    group: number;
  }

  const decorated: Decorated[] = params.runners.map((r) => {
    const isLeft = r.left_at !== null;
    const isFinished = !isLeft && r.finish_s !== null;
    const status: EnrichedRunnerStatus = isLeft
      ? 'left'
      : isFinished
        ? 'finished'
        : r.connected
          ? 'active'
          : 'disconnected';

    const group = mode === 'distance' ? (isFinished ? 0 : isLeft ? 2 : 1) : isLeft ? 1 : 0;
    const finishedAtMs =
      isFinished && r.finish_s !== null && goAtMs !== null
        ? goAtMs + Math.round(r.finish_s * 1000)
        : null;

    return {
      runner_id: r.runner_id,
      display_name: r.display_name,
      initial: extractInitial(r.display_name),
      color_key: colorKeyForColor(r.color),
      status,
      distance_m: round2(r.distance_m),
      finish_s: r.finish_s,
      progress_pct: computeProgressPct({
        mode,
        targetValue,
        distanceM: r.distance_m,
        finished: isFinished,
        goAtMs,
        serverNowMs,
      }),
      finished_at_ms: finishedAtMs,
      group,
    };
  });

  decorated.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group;

    if (mode === 'distance') {
      if (a.group === 0) {
        const fa = a.finish_s ?? Number.MAX_SAFE_INTEGER;
        const fb = b.finish_s ?? Number.MAX_SAFE_INTEGER;
        if (fa !== fb) return fa - fb;
      }
      if (a.distance_m !== b.distance_m) return b.distance_m - a.distance_m;
      return a.runner_id.localeCompare(b.runner_id);
    }

    // Timed mode ranks by distance DESC
    if (a.distance_m !== b.distance_m) return b.distance_m - a.distance_m;
    const fa = a.finish_s ?? Number.MAX_SAFE_INTEGER;
    const fb = b.finish_s ?? Number.MAX_SAFE_INTEGER;
    if (fa !== fb) return fa - fb;
    return a.runner_id.localeCompare(b.runner_id);
  });

  const out: EnrichedRunnerStanding[] = [];
  for (let i = 0; i < decorated.length; i++) {
    const cur = decorated[i];
    const prev = i > 0 ? decorated[i - 1] : null;
    const isTiedWithPrev =
      prev !== null &&
      prev.group === cur.group &&
      (mode === 'distance' && cur.group === 0
        ? prev.finish_s === cur.finish_s
        : Math.abs(prev.distance_m - cur.distance_m) < 0.01);

    const rank = isTiedWithPrev && prev ? out[i - 1].rank : i + 1;
    out.push({
      runner_id: cur.runner_id,
      display_name: cur.display_name,
      initial: cur.initial,
      color_key: cur.color_key,
      rank,
      progress_pct: cur.progress_pct,
      distance_m: cur.distance_m,
      gap_to_me_m: 0,
      status: cur.status,
      finished_at_ms: cur.finished_at_ms,
    });
  }

  return out;
}

export function buildRaceMeta(
  mode: RoomMode,
  targetValue: number,
  status: RoomStatus,
): EnrichedStandingsRaceMeta {
  const formatted = formatUiTarget(mode, targetValue);
  return {
    type: mode,
    target: formatted.target,
    unit: formatted.unit,
    status,
  };
}

export function personalizeStandingsPayload(
  payload: Record<string, unknown>,
  meRunnerId: string,
): Record<string, unknown> {
  const runnersRaw = Array.isArray(payload['runners'])
    ? (payload['runners'] as EnrichedRunnerStanding[])
    : [];
  const me = runnersRaw.find((r) => r.runner_id === meRunnerId);
  const meDistanceM = me?.distance_m ?? 0;

  return {
    ...payload,
    me_runner_id: meRunnerId,
    runners: runnersRaw.map((r) => ({
      ...r,
      gap_to_me_m: round2(r.distance_m - meDistanceM),
    })),
  };
}
