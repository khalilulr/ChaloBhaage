import * as fs from 'fs';
import * as path from 'path';
import { TrackPoint } from '../types';

export interface ParsedGpx {
  name?: string;
  declared_distance_m?: number;
  points: TrackPoint[];
}

export interface ParsedGpxFixture extends ParsedGpx {
  filename: string;
}

const TRKPT_REGEX = /<trkpt\b([^>]*?)(?:\/>|>([\s\S]*?)<\/trkpt>)/gi;
const ATTR_LAT_REGEX = /\blat=["']([^"']+)["']/i;
const ATTR_LON_REGEX = /\blon=["']([^"']+)["']/i;
const ELE_REGEX = /<ele>\s*([^<]+?)\s*<\/ele>/i;
const TIME_REGEX = /<time>\s*([^<]+?)\s*<\/time>/i;
const NAME_REGEX = /<name>\s*([^<]+?)\s*<\/name>/i;
const DISTANCE_REGEX = /<(?:[\w-]+:)?distance>\s*([^<]+?)\s*<\/(?:[\w-]+:)?distance>/i;

/**
 * Parses a GPX XML document into normalized `TrackPoint[]` (with `t` in Unix seconds).
 */
export function parseGpx(xml: string): ParsedGpx {
  const points: TrackPoint[] = [];
  let fallbackT = 0;

  let match: RegExpExecArray | null;
  TRKPT_REGEX.lastIndex = 0;

  while ((match = TRKPT_REGEX.exec(xml)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';

    const latMatch = ATTR_LAT_REGEX.exec(attrs);
    const lonMatch = ATTR_LON_REGEX.exec(attrs);
    if (!latMatch || !lonMatch) continue;

    const lat = Number(latMatch[1]);
    const lng = Number(lonMatch[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    let t = fallbackT;
    const timeMatch = TIME_REGEX.exec(inner);
    if (timeMatch) {
      const parsedMs = Date.parse(timeMatch[1]);
      if (!Number.isNaN(parsedMs)) {
        t = parsedMs / 1000;
      }
    }
    fallbackT = t + 1;

    const eleMatch = ELE_REGEX.exec(inner);
    const alt = eleMatch ? Number(eleMatch[1]) : undefined;

    points.push({
      lat,
      lng,
      t,
      ...(alt !== undefined && Number.isFinite(alt) ? { alt } : {}),
    });
  }

  const nameMatch = NAME_REGEX.exec(xml);
  const distMatch = DISTANCE_REGEX.exec(xml);
  const declaredDist = distMatch ? Number(distMatch[1]) : undefined;

  return {
    ...(nameMatch ? { name: nameMatch[1].trim() } : {}),
    ...(declaredDist !== undefined && Number.isFinite(declaredDist)
      ? { declared_distance_m: declaredDist }
      : {}),
    points,
  };
}

/**
 * Loads and parses all `.gpx` files from `dirPath` (default `test/fixtures/real`).
 * Returns an empty array if the directory does not exist or contains no GPX files.
 */
export function loadRealGpxFixtures(dirPath: string): ParsedGpxFixture[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }

  const entries = fs
    .readdirSync(dirPath)
    .filter((f) => f.toLowerCase().endsWith('.gpx'))
    .sort();

  return entries.map((filename) => {
    const xml = fs.readFileSync(path.join(dirPath, filename), 'utf-8');
    return {
      filename,
      ...parseGpx(xml),
    };
  });
}
