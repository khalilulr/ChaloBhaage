import { posix } from 'path';
import {
  BLOCKED_PREFIXES,
  HttpMethod,
  ROUTE_TABLE,
  RouteEntry,
  RouteProtocol,
} from './route-table';

interface CompiledRoute {
  entry: RouteEntry;
  regex: RegExp;
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compiles a route pattern into an anchored RegExp:
 * - `/prefix/*` -> matches `/prefix/` followed by one or more chars
 * - `/prefix*`  -> matches `/prefix` or `/prefix/...` on a segment boundary
 * - `{param}`   -> matches one non-empty path segment `[^/]+`
 * - literal     -> exact match
 */
export function compilePattern(pattern: string): RegExp {
  if (pattern.endsWith('/*')) {
    const base = pattern.slice(0, -2);
    return new RegExp(`^${compileSegments(base)}\\/.+$`);
  }
  if (pattern.endsWith('*')) {
    const base = pattern.slice(0, -1);
    return new RegExp(`^${compileSegments(base)}(?:\\/.*)?$`);
  }
  return new RegExp(`^${compileSegments(pattern)}$`);
}

function compileSegments(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => {
      if (
        segment.startsWith('{') &&
        segment.endsWith('}') &&
        segment.length > 2
      ) {
        return '[^/]+';
      }
      return escapeRegex(segment);
    })
    .join('\\/');
}

const COMPILED_ROUTES: CompiledRoute[] = ROUTE_TABLE.map((entry) => ({
  entry,
  regex: compilePattern(entry.pattern),
}));

/**
 * Extracts and validates the pathname from a raw request URL.
 * Returns null if the path is malformed or attempts traversal.
 */
export function extractSafePathname(rawUrl: string): string | null {
  const qIndex = rawUrl.indexOf('?');
  const rawPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);

  if (rawPath.includes('\\') || rawPath.includes('\0')) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  if (decoded.includes('\\') || decoded.includes('\0')) {
    return null;
  }

  // Reject any path containing explicit '..' or '.' segments before normalization
  const rawSegments = decoded.split('/');
  if (rawSegments.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }

  const normalized = posix.normalize(decoded);
  if (!normalized.startsWith('/')) {
    return null;
  }

  return normalized;
}

export function isBlockedPath(pathname: string): boolean {
  return BLOCKED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export interface MatchRouteOptions {
  subscriptionsEnabled?: boolean;
}

export function matchRoute(
  method: string,
  rawUrl: string,
  protocol: RouteProtocol = 'http',
  options: MatchRouteOptions = {},
): RouteEntry | null {
  const pathname = extractSafePathname(rawUrl);
  if (!pathname) {
    return null;
  }

  if (isBlockedPath(pathname)) {
    return null;
  }

  const upperMethod = method.toUpperCase() as HttpMethod;
  const subscriptionsEnabled = options.subscriptionsEnabled ?? false;

  for (const compiled of COMPILED_ROUTES) {
    const { entry, regex } = compiled;
    if (entry.protocol !== protocol) {
      continue;
    }
    if (!entry.methods.includes('*') && !entry.methods.includes(upperMethod)) {
      continue;
    }
    if (regex.test(pathname)) {
      if (entry.upstream === 'subscription' && !subscriptionsEnabled) {
        return null;
      }
      return entry;
    }
  }

  return null;
}
