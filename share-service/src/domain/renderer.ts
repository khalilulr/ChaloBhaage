import sharp from 'sharp';
import { decodePolyline } from './polyline';
import { sanitizePublicTitle } from './route-privacy';
import {
  LatLngPoint,
  NormalizedPoint,
  PodiumEntry,
  RenderCardInput,
  SHARE_INCLUDE_OPTIONS,
  SHARE_THEMES,
  ShareIncludeOption,
  ShareTheme,
  ShareThemeColors,
} from './types';

export const CARD_WIDTH = 1080;
export const CARD_HEIGHT = 1350;

export const CARD_COLORS = {
  background: '#F1EDE4',
  surface: '#E6E0D3',
  border: '#CFC7B6',
  text: '#17191B',
  mutedText: '#5A5E63',
  accent: '#FF5B1F',
  routeLine: '#000000',
} as const;

export const DEFAULT_THEME_COLORS: ShareThemeColors = {
  background: CARD_COLORS.background,
  surface: CARD_COLORS.surface,
  border: CARD_COLORS.border,
  text: CARD_COLORS.text,
  muted_text: CARD_COLORS.mutedText,
  accent: CARD_COLORS.accent,
  route_stroke: CARD_COLORS.routeLine,
};

interface ResolvedPalette {
  background: string;
  surface: string;
  border: string;
  text: string;
  mutedText: string;
  accent: string;
  routeLine: string;
}

function resolvePalette(themeColors?: ShareThemeColors): ResolvedPalette {
  const c = themeColors ?? DEFAULT_THEME_COLORS;
  return {
    background: c.background,
    surface: c.surface,
    border: c.border,
    text: c.text,
    mutedText: c.muted_text,
    accent: c.accent,
    routeLine: c.route_stroke,
  };
}

const ALLOWED_INCLUDES = new Set<string>(SHARE_INCLUDE_OPTIONS);
const ALLOWED_THEMES = new Set<string>(SHARE_THEMES);

export class InvalidIncludeError extends Error {
  constructor(public readonly invalidValues: string[]) {
    super(`Unknown include option(s): ${invalidValues.join(', ')}`);
    this.name = 'InvalidIncludeError';
  }
}

export class InvalidThemeError extends Error {
  constructor(public readonly theme: string) {
    super(`Unsupported theme: ${theme}`);
    this.name = 'InvalidThemeError';
  }
}

export class CardRenderError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'CardRenderError';
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export type SvgToPngRasterizer = (svgBuffer: Buffer) => Promise<Buffer>;

/**
 * Validates and deduplicates requested include options, rejecting unknown values.
 */
export function validateIncludeOptions(include: readonly string[]): ShareIncludeOption[] {
  const invalid = include.filter((item) => !ALLOWED_INCLUDES.has(item));
  if (invalid.length > 0) {
    throw new InvalidIncludeError(invalid);
  }
  const seen = new Set<ShareIncludeOption>();
  for (const item of include) {
    seen.add(item as ShareIncludeOption);
  }
  return Array.from(seen);
}

/**
 * Validates the card theme, defaulting to `'default'`.
 */
export function validateTheme(theme?: string): ShareTheme {
  if (theme === undefined || theme === '') {
    return 'default';
  }
  if (!ALLOWED_THEMES.has(theme)) {
    throw new InvalidThemeError(theme);
  }
  return theme as ShareTheme;
}

/**
 * Truncates a display label cleanly so long names never overflow the 1080px canvas.
 */
export function truncateLabel(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 3) {
    return normalized.slice(0, Math.max(0, maxChars));
  }
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatDistanceKm(distanceM?: number | null): string {
  if (distanceM === null || distanceM === undefined || !Number.isFinite(distanceM)) {
    return '0.00 KM';
  }
  const km = Math.max(0, distanceM) / 1000;
  return `${km.toFixed(2)} KM`;
}

export function formatDuration(durationS?: number | null): string {
  if (durationS === null || durationS === undefined || !Number.isFinite(durationS)) {
    return '00:00';
  }
  const total = Math.max(0, Math.round(durationS));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatPace(paceSPerKm?: number | null): string {
  if (
    paceSPerKm === null ||
    paceSPerKm === undefined ||
    !Number.isFinite(paceSPerKm) ||
    paceSPerKm <= 0
  ) {
    return '--:-- /KM';
  }
  const total = Math.round(paceSPerKm);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')} /KM`;
}

export function formatDateLabel(dateIso?: string | null): string {
  if (!dateIso) {
    return '';
  }
  const parsed = new Date(dateIso);
  if (Number.isNaN(parsed.getTime())) {
    return '';
  }
  return parsed
    .toLocaleDateString('en-US', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    })
    .toUpperCase();
}

export interface ProjectedRoute {
  pathData: string | null;
  startPoint: { x: number; y: number } | null;
  endPoint: { x: number; y: number } | null;
}

/**
 * Projects geographic route points into SVG viewport coordinates using equirectangular
 * cosine correction, scaled uniformly to fit and centered inside the target box.
 */
export function projectRouteToBox(
  points: readonly LatLngPoint[],
  box: { x: number; y: number; width: number; height: number; padding: number },
): ProjectedRoute {
  if (points.length === 0) {
    return { pathData: null, startPoint: null, endPoint: null };
  }

  const innerX = box.x + box.padding;
  const innerY = box.y + box.padding;
  const innerW = Math.max(1, box.width - box.padding * 2);
  const innerH = Math.max(1, box.height - box.padding * 2);

  const avgLat = points.reduce((sum, p) => sum + p.lat, 0) / points.length;
  const cosLat = Math.max(0.1, Math.cos((avgLat * Math.PI) / 180));

  const projected = points.map((p) => ({
    x: p.lng * cosLat,
    y: -p.lat,
  }));

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const pt of projected) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const spanX = maxX - minX;
  const spanY = maxY - minY;

  if (spanX === 0 && spanY === 0) {
    const center = {
      x: Number((innerX + innerW / 2).toFixed(1)),
      y: Number((innerY + innerH / 2).toFixed(1)),
    };
    return { pathData: null, startPoint: center, endPoint: center };
  }

  const scale =
    spanX === 0
      ? innerH / spanY
      : spanY === 0
        ? innerW / spanX
        : Math.min(innerW / spanX, innerH / spanY);

  const drawnW = spanX * scale;
  const drawnH = spanY * scale;
  const offsetX = innerX + (innerW - drawnW) / 2;
  const offsetY = innerY + (innerH - drawnH) / 2;

  const canvasPoints = projected.map((pt) => ({
    x: Number((offsetX + (pt.x - minX) * scale).toFixed(1)),
    y: Number((offsetY + (pt.y - minY) * scale).toFixed(1)),
  }));

  const pathData = canvasPoints
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`)
    .join(' ');

  return {
    pathData,
    startPoint: canvasPoints[0],
    endPoint: canvasPoints[canvasPoints.length - 1],
  };
}

function projectNormalizedToBox(
  normalizedPoints: readonly NormalizedPoint[],
  box: { x: number; y: number; width: number; height: number; padding: number },
): ProjectedRoute {
  if (normalizedPoints.length === 0) {
    return { pathData: null, startPoint: null, endPoint: null };
  }

  const innerX = box.x + box.padding;
  const innerY = box.y + box.padding;
  const innerW = Math.max(1, box.width - box.padding * 2);
  const innerH = Math.max(1, box.height - box.padding * 2);

  const canvasPoints = normalizedPoints.map(([nx, ny]) => ({
    x: Number((innerX + nx * innerW).toFixed(1)),
    y: Number((innerY + ny * innerH).toFixed(1)),
  }));

  if (canvasPoints.length === 1) {
    return { pathData: null, startPoint: canvasPoints[0], endPoint: canvasPoints[0] };
  }

  const pathData = canvasPoints
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`)
    .join(' ');

  return {
    pathData,
    startPoint: canvasPoints[0],
    endPoint: canvasPoints[canvasPoints.length - 1],
  };
}

function buildRouteSection(
  palette: ResolvedPalette,
  polyline?: string | null,
  normalizedPoints?: readonly NormalizedPoint[] | null,
): string {
  const box = { x: 72, y: 420, width: 936, height: 460, padding: 52 };
  const projected =
    normalizedPoints && normalizedPoints.length > 0
      ? projectNormalizedToBox(normalizedPoints, box)
      : projectRouteToBox(polyline ? decodePolyline(polyline) : [], box);

  const parts: string[] = [
    `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="24" fill="${palette.surface}" stroke="${palette.border}" stroke-width="2"/>`,
  ];

  if (projected.pathData && projected.startPoint && projected.endPoint) {
    parts.push(
      `<path d="${projected.pathData}" fill="none" stroke="${palette.routeLine}" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
    parts.push(
      `<circle cx="${projected.startPoint.x}" cy="${projected.startPoint.y}" r="11" fill="${palette.accent}"/>`,
    );
    parts.push(
      `<circle cx="${projected.endPoint.x}" cy="${projected.endPoint.y}" r="11" fill="${palette.routeLine}"/>`,
    );
  } else if (projected.startPoint) {
    parts.push(
      `<circle cx="${projected.startPoint.x}" cy="${projected.startPoint.y}" r="14" fill="${palette.routeLine}"/>`,
    );
    parts.push(
      `<circle cx="${projected.startPoint.x}" cy="${projected.startPoint.y}" r="6" fill="${palette.accent}"/>`,
    );
  } else {
    parts.push(
      `<text x="540" y="${box.y + box.height / 2 + 10}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="700" letter-spacing="3" fill="${palette.mutedText}">NO ROUTE DATA</text>`,
    );
  }

  return parts.join('\n  ');
}

function buildMetricCards(
  palette: ResolvedPalette,
  includes: Set<ShareIncludeOption>,
  input: RenderCardInput,
  topY: number,
): { svg: string; nextY: number } {
  const hasPace = includes.has('pace');
  const hasCoins = includes.has('coins');
  if (!hasPace && !hasCoins) {
    return { svg: '', nextY: topY };
  }

  const cardH = 148;
  const parts: string[] = [];

  if (hasPace && hasCoins) {
    const cardW = 452;
    parts.push(
      renderSingleMetricBox(
        palette,
        72,
        topY,
        cardW,
        cardH,
        'PACE',
        formatPace(input.avg_pace_s_per_km),
        palette.text,
      ),
    );
    parts.push(
      renderSingleMetricBox(
        palette,
        556,
        topY,
        cardW,
        cardH,
        'COINS',
        `+${Math.max(0, Math.round(input.coins_awarded ?? 0))}`,
        palette.accent,
      ),
    );
  } else if (hasPace) {
    parts.push(
      renderSingleMetricBox(
        palette,
        72,
        topY,
        936,
        cardH,
        'PACE',
        formatPace(input.avg_pace_s_per_km),
        palette.text,
      ),
    );
  } else {
    parts.push(
      renderSingleMetricBox(
        palette,
        72,
        topY,
        936,
        cardH,
        'COINS',
        `+${Math.max(0, Math.round(input.coins_awarded ?? 0))}`,
        palette.accent,
      ),
    );
  }

  return { svg: parts.join('\n  '), nextY: topY + cardH + 28 };
}

function renderSingleMetricBox(
  palette: ResolvedPalette,
  x: number,
  y: number,
  width: number,
  height: number,
  label: string,
  value: string,
  valueColor: string,
): string {
  return [
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="20" fill="${palette.surface}" stroke="${palette.border}" stroke-width="2"/>`,
    `<text x="${x + 32}" y="${y + 48}" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700" letter-spacing="3" fill="${palette.mutedText}">${escapeXml(label)}</text>`,
    `<text x="${x + 32}" y="${y + 112}" font-family="DejaVu Sans, Arial, sans-serif" font-size="52" font-weight="800" fill="${valueColor}">${escapeXml(value)}</text>`,
  ].join('\n  ');
}

function formatPodiumMetric(entry: PodiumEntry): string {
  if (entry.finish_s !== null && entry.finish_s !== undefined && Number.isFinite(entry.finish_s)) {
    return formatDuration(entry.finish_s);
  }
  if (
    entry.distance_m !== null &&
    entry.distance_m !== undefined &&
    Number.isFinite(entry.distance_m)
  ) {
    return formatDistanceKm(entry.distance_m);
  }
  return 'FINISHED';
}

function buildPodiumSection(
  palette: ResolvedPalette,
  podium: readonly PodiumEntry[] | undefined,
  topY: number,
): string {
  const entries = (podium ?? []).slice(0, 3);
  const boxH = Math.max(160, 76 + entries.length * 56);
  const parts: string[] = [
    `<rect x="72" y="${topY}" width="936" height="${boxH}" rx="20" fill="${palette.surface}" stroke="${palette.border}" stroke-width="2"/>`,
    `<text x="104" y="${topY + 48}" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700" letter-spacing="3" fill="${palette.mutedText}">PODIUM</text>`,
  ];

  if (entries.length === 0) {
    parts.push(
      `<text x="104" y="${topY + 110}" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" font-weight="700" fill="${palette.text}">NO FINISHERS</text>`,
    );
    return parts.join('\n  ');
  }

  entries.forEach((entry, idx) => {
    const rowY = topY + 102 + idx * 54;
    const rankColor = entry.rank === 1 ? palette.accent : palette.text;
    const displayName = escapeXml(
      truncateLabel(sanitizePublicTitle(entry.name || 'Runner', 'Runner'), 18),
    );
    const metric = escapeXml(formatPodiumMetric(entry));
    const rankLabel = `#${entry.rank}${entry.tied ? 'T' : ''}`;

    parts.push(
      `<text x="104" y="${rowY}" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" font-weight="800" fill="${rankColor}">${rankLabel}</text>`,
    );
    parts.push(
      `<text x="196" y="${rowY}" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" font-weight="700" fill="${palette.text}">${displayName}</text>`,
    );
    parts.push(
      `<text x="976" y="${rowY}" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="700" fill="${palette.mutedText}">${metric}</text>`,
    );
  });

  return parts.join('\n  ');
}

/**
 * Builds the 1080x1350 SVG string for a ChaloBhaage share card.
 * Never embeds map tiles, street names, or raw geographic coordinate text.
 */
export function buildCardSvg(input: RenderCardInput): string {
  const validIncludes = validateIncludeOptions(input.include);
  if (!input.theme_colors) {
    validateTheme(input.theme);
  }
  const palette = resolvePalette(input.theme_colors);

  const includeSet = new Set<ShareIncludeOption>(validIncludes);
  const safeTitle = escapeXml(
    truncateLabel(sanitizePublicTitle(input.title || 'ChaloBhaage', 'ChaloBhaage'), 24),
  );
  const kindBadge = input.kind === 'race' ? 'RACE' : 'RUN';
  const dateLabel = escapeXml(formatDateLabel(input.date_iso));
  const distanceLabel = escapeXml(formatDistanceKm(input.distance_m));
  const durationLabel = escapeXml(formatDuration(input.duration_s));

  const sections: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}">`,
    `  <rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="${palette.background}"/>`,
    `  <rect x="0" y="0" width="${CARD_WIDTH}" height="16" fill="${palette.accent}"/>`,
    `  <text x="72" y="102" font-family="DejaVu Sans, Arial, sans-serif" font-size="32" font-weight="900" letter-spacing="4" fill="${palette.text}">CHALOBHAAGE</text>`,
    `  <rect x="858" y="64" width="150" height="52" rx="26" fill="${palette.accent}"/>`,
    `  <text x="933" y="99" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="800" letter-spacing="2" fill="${palette.background}">${kindBadge}</text>`,
    `  <text x="72" y="206" font-family="DejaVu Sans, Arial, sans-serif" font-size="56" font-weight="800" fill="${palette.text}">${safeTitle}</text>`,
  ];

  if (dateLabel) {
    sections.push(
      `  <text x="72" y="252" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700" letter-spacing="2" fill="${palette.mutedText}">${dateLabel}</text>`,
    );
  }

  sections.push(
    `  <text x="72" y="346" font-family="DejaVu Sans, Arial, sans-serif" font-size="76" font-weight="900" fill="${palette.text}">${distanceLabel}</text>`,
    `  <text x="1008" y="346" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="54" font-weight="700" fill="${palette.mutedText}">${durationLabel}</text>`,
  );

  let cursorY = 420;
  if (includeSet.has('route')) {
    sections.push(`  ${buildRouteSection(palette, input.route_polyline, input.normalized_points)}`);
    cursorY = 910;
  }

  const metrics = buildMetricCards(palette, includeSet, input, cursorY);
  if (metrics.svg) {
    sections.push(`  ${metrics.svg}`);
    cursorY = metrics.nextY;
  }

  if (includeSet.has('podium')) {
    sections.push(`  ${buildPodiumSection(palette, input.podium, cursorY)}`);
  }

  sections.push(
    `  <circle cx="82" cy="1288" r="7" fill="${palette.accent}"/>`,
    `  <text x="102" y="1296" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700" letter-spacing="2" fill="${palette.mutedText}">CHALOBHAAGE.IN</text>`,
    `</svg>`,
  );

  return sections.join('\n');
}

const defaultRasterizer: SvgToPngRasterizer = async (svgBuffer: Buffer): Promise<Buffer> => {
  return sharp(svgBuffer, { density: 72 }).png().toBuffer();
};

/**
 * Renders a 1080x1350 PNG share card from an SVG template via sharp.
 * Throws `InvalidIncludeError` / `InvalidThemeError` for invalid inputs and
 * `CardRenderError` if rasterization fails.
 */
export async function renderShareCard(
  input: RenderCardInput,
  rasterize: SvgToPngRasterizer = defaultRasterizer,
): Promise<Buffer> {
  const svg = buildCardSvg(input);
  try {
    const pngBuffer = await rasterize(Buffer.from(svg, 'utf8'));
    if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 8) {
      throw new CardRenderError('Renderer produced an empty PNG buffer.');
    }
    return pngBuffer;
  } catch (err) {
    if (err instanceof CardRenderError) {
      throw err;
    }
    throw new CardRenderError('Failed to rasterize share card SVG to PNG.', err);
  }
}
