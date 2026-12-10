export const SHARE_KINDS = ['run', 'race'] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

export const SHARE_INCLUDE_OPTIONS = ['route', 'pace', 'coins', 'podium'] as const;
export type ShareIncludeOption = (typeof SHARE_INCLUDE_OPTIONS)[number];

export const SHARE_THEMES = ['default'] as const;
export type ShareTheme = (typeof SHARE_THEMES)[number];

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export interface PodiumEntry {
  rank: number;
  name: string;
  finish_s?: number | null;
  distance_m?: number | null;
  tied?: boolean;
}

export interface RenderCardInput {
  kind: ShareKind;
  title: string;
  include: readonly ShareIncludeOption[];
  theme?: ShareTheme;
  distance_m?: number | null;
  duration_s?: number | null;
  avg_pace_s_per_km?: number | null;
  coins_awarded?: number | null;
  route_polyline?: string | null;
  podium?: readonly PodiumEntry[];
  date_iso?: string | null;
}
