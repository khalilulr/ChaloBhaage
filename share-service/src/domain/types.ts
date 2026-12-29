export const SHARE_KINDS = ['run', 'race'] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

export const SHARE_STATUSES = ['active', 'revoked', 'expired', 'disabled'] as const;
export type ShareStatus = (typeof SHARE_STATUSES)[number];

export const SHARE_INCLUDE_OPTIONS = ['route', 'pace', 'coins', 'podium'] as const;
export type ShareIncludeOption = (typeof SHARE_INCLUDE_OPTIONS)[number];

export const SHARE_THEMES = ['default', 'chalk'] as const;
export type ShareTheme = (typeof SHARE_THEMES)[number];

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export type NormalizedPoint = [number, number];

export interface RoutePreview {
  points: NormalizedPoint[];
}

export interface ShareCardOptions {
  route: boolean;
  pace: boolean;
  coins: boolean;
  podium: boolean;
}

export interface ShareThemeColors {
  background: string;
  surface: string;
  border: string;
  text: string;
  muted_text: string;
  accent: string;
  route_stroke: string;
}

export interface PodiumEntry {
  rank: number;
  field_size?: number;
  finish_s?: number | null;
  distance_m?: number | null;
  tied?: boolean;
}

export interface RenderCardInput {
  kind: ShareKind;
  title: string;
  include: readonly ShareIncludeOption[];
  theme?: string;
  theme_colors?: ShareThemeColors;
  distance_m?: number | null;
  duration_s?: number | null;
  avg_pace_s_per_km?: number | null;
  coins_awarded?: number | null;
  route_polyline?: string | null;
  normalized_points?: readonly NormalizedPoint[] | null;
  podium?: readonly PodiumEntry[];
  date_iso?: string | null;
  display_name?: string | null;
}
