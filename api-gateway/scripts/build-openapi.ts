import * as fs from 'fs';
import * as path from 'path';
import { matchRoute } from '../src/config/route-matcher';
import { UpstreamService } from '../src/config/route-table';

type JsonObject = Record<string, unknown>;

interface ServiceSpecSource {
  key: string;
  tag: string;
  description: string;
  port: number;
  upstream: UpstreamService;
  specRelativePath: string;
  liveDocsJsonPath: string;
}

const HTTP_METHODS = new Set([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
]);

const COMPONENT_SECTIONS = [
  'schemas',
  'responses',
  'parameters',
  'examples',
  'requestBodies',
  'headers',
  'links',
  'callbacks',
] as const;

const SERVICE_SOURCES: readonly ServiceSpecSource[] = [
  {
    key: 'identity',
    tag: 'Identity',
    description:
      'Guest creation, OAuth/email authentication, token refresh/logout, and user profile (/v1/guests, /v1/auth/*, /v1/me*).',
    port: 3001,
    upstream: 'identity',
    specRelativePath: '../../identity-service/openapi.json',
    liveDocsJsonPath: '/docs-json',
  },
  {
    key: 'activity',
    tag: 'Activity',
    description:
      'Run, walk, and treadmill activity submission, history, summaries, and deletion (/v1/activities*).',
    port: 3002,
    upstream: 'activity',
    specRelativePath: '../../activity-service/openapi.json',
    liveDocsJsonPath: '/v1/docs-json',
  },
  {
    key: 'verification',
    tag: 'Verification',
    description:
      'Anti-cheat level access checks and activity verification appeals (/v1/me/level-access, /v1/appeals*, /v1/activities/{id}/appeal).',
    port: 3003,
    upstream: 'verification',
    specRelativePath: '../../verification-service/openapi.json',
    liveDocsJsonPath: '/v1/docs-json',
  },
  {
    key: 'wallet',
    tag: 'Wallet',
    description:
      'Coin wallet balance, ledger, shop catalog, owned items, and purchases (/v1/wallet*, /v1/shop*).',
    port: 3004,
    upstream: 'wallet',
    specRelativePath: '../../wallet-service/openapi.json',
    liveDocsJsonPath: '/docs-json',
  },
  {
    key: 'progression',
    tag: 'Progression',
    description:
      'Levels, level skips, user progression profile, badges, leaderboard, and streak freezes (/v1/levels*, /v1/me/profile, /v1/me/badges*, /v1/leaderboard, /v1/streak/*).',
    port: 3005,
    upstream: 'progression',
    specRelativePath: '../../progression-service/openapi.json',
    liveDocsJsonPath: '/docs-json',
  },
  {
    key: 'room',
    tag: 'Room',
    description:
      'Multiplayer race rooms lifecycle and standings (/v1/rooms*). WebSocket upgrades at WS /rooms/* are not shown in REST Swagger.',
    port: 3006,
    upstream: 'room',
    specRelativePath: '../../room-service/openapi.json',
    liveDocsJsonPath: '/docs-json',
  },
  {
    key: 'share',
    tag: 'Share',
    description:
      'Share card creation/deletion and public Open Graph / PNG share links (/v1/shares*, /s/*).',
    port: 3007,
    upstream: 'share',
    specRelativePath: '../../share-service/openapi.json',
    liveDocsJsonPath: '/docs-json',
  },
  {
    key: 'subscription',
    tag: 'Subscription',
    description:
      'Subscription status, Apple/Google receipt verification, and restore (/v1/subscription*).',
    port: 3008,
    upstream: 'subscription',
    specRelativePath: '../../subscription-service/openapi.json',
    liveDocsJsonPath: '/docs-json',
  },
  {
    key: 'config',
    tag: 'Config',
    description: 'Public published gameplay & shop configuration (/v1/config).',
    port: 3009,
    upstream: 'config',
    specRelativePath: '../../config-service/openapi.json',
    liveDocsJsonPath: '/docs-json',
  },
  {
    key: 'notification',
    tag: 'Notification',
    description:
      'Device push token registration and notification preferences (/v1/devices*, /v1/notification-prefs).',
    port: 3010,
    upstream: 'notification',
    specRelativePath: '../../notification-service/openapi.json',
    liveDocsJsonPath: '/docs-json',
  },
];

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sortKeysDeterministic(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeterministic);
  }
  if (!isRecord(value)) {
    return value;
  }
  const sorted: JsonObject = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = sortKeysDeterministic(value[key]);
  }
  return sorted;
}

async function fetchLiveSpec(url: string): Promise<JsonObject | null> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const parsed = (await res.json()) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function loadServiceSpec(
  source: ServiceSpecSource,
  options: { preferLive: boolean; allowLiveFallback: boolean },
): Promise<JsonObject> {
  const staticPath = path.resolve(__dirname, source.specRelativePath);

  if (options.preferLive) {
    const liveUrl = `http://localhost:${source.port}${source.liveDocsJsonPath}`;
    const live = await fetchLiveSpec(liveUrl);
    if (live) {
      return live;
    }
  }

  if (fs.existsSync(staticPath)) {
    const raw = fs.readFileSync(staticPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed)) {
      return parsed;
    }
  }

  if (options.allowLiveFallback) {
    const liveUrl = `http://localhost:${source.port}${source.liveDocsJsonPath}`;
    const live = await fetchLiveSpec(liveUrl);
    if (live) {
      return live;
    }
  }

  throw new Error(
    `Unable to load OpenAPI spec for ${source.key} from ${staticPath}`,
  );
}

function isIncludedGatewayOperation(
  source: ServiceSpecSource,
  method: string,
  routePath: string,
): boolean {
  if (
    routePath.startsWith('/health') ||
    routePath.startsWith('/.well-known') ||
    routePath.startsWith('/internal') ||
    routePath === '/admin' ||
    routePath.startsWith('/admin/') ||
    routePath.startsWith('/admin-api')
  ) {
    return false;
  }

  const matched = matchRoute(method.toUpperCase(), routePath, 'http', {
    subscriptionsEnabled: true,
  });
  return matched !== null && matched.upstream === source.upstream;
}

function rewriteRefs(
  node: unknown,
  refMap: ReadonlyMap<string, string>,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => rewriteRefs(item, refMap));
  }
  if (!isRecord(node)) {
    return node;
  }
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' && typeof v === 'string') {
      out[k] = refMap.get(v) ?? v;
    } else {
      out[k] = rewriteRefs(v, refMap);
    }
  }
  return out;
}

function collectReferencedComponentRefs(
  node: unknown,
  found: Set<string>,
): void {
  if (Array.isArray(node)) {
    for (const item of node) collectReferencedComponentRefs(item, found);
    return;
  }
  if (!isRecord(node)) return;
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' && typeof v === 'string' && v.startsWith('#/components/')) {
      found.add(v);
    } else {
      collectReferencedComponentRefs(v, found);
    }
  }
}

export async function buildMergedOpenApiDocument(options?: {
  preferLive?: boolean;
  allowLiveFallback?: boolean;
  gatewayUrl?: string;
}): Promise<{
  document: JsonObject;
  countsByTag: Record<string, number>;
  skipped: Array<{
    service: string;
    method: string;
    path: string;
    reason: string;
  }>;
}> {
  const preferLive = options?.preferLive ?? false;
  const allowLiveFallback = options?.allowLiveFallback ?? true;
  const gatewayUrl =
    options?.gatewayUrl ??
    (process.env['GATEWAY_PUBLIC_URL'] ||
      process.env['PUBLIC_BASE_URL'] ||
      'http://localhost:3000');

  const loaded = await Promise.all(
    SERVICE_SOURCES.map(async (source) => ({
      source,
      spec: await loadServiceSpec(source, { preferLive, allowLiveFallback }),
    })),
  );

  // 1. Detect component name collisions across services
  const sectionOwners: Record<string, Map<string, Set<string>>> = {};
  for (const section of COMPONENT_SECTIONS) {
    sectionOwners[section] = new Map();
  }

  for (const { source, spec } of loaded) {
    const components = isRecord(spec['components']) ? spec['components'] : {};
    for (const section of COMPONENT_SECTIONS) {
      const bucket = components[section];
      if (!isRecord(bucket)) continue;
      for (const name of Object.keys(bucket)) {
        const owners = sectionOwners[section].get(name) ?? new Set<string>();
        owners.add(source.key);
        sectionOwners[section].set(name, owners);
      }
    }
  }

  // 2. Merge paths, components, securitySchemes, and tags
  const mergedPaths: JsonObject = {};
  const mergedComponents: Record<string, JsonObject> = {};
  for (const section of COMPONENT_SECTIONS) {
    mergedComponents[section] = {};
  }
  const mergedSecuritySchemes: JsonObject = {};
  const usedOperationIds = new Set<string>();
  const countsByTag: Record<string, number> = {};
  const skipped: Array<{
    service: string;
    method: string;
    path: string;
    reason: string;
  }> = [];

  for (const { source, spec } of loaded) {
    // 2a. Security schemes merge
    const rawComponents = isRecord(spec['components']) ? spec['components'] : {};
    const rawSchemes = isRecord(rawComponents['securitySchemes'])
      ? rawComponents['securitySchemes']
      : {};
    const schemeRenameMap = new Map<string, string>();

    for (const [schemeName, schemeDef] of Object.entries(rawSchemes)) {
      const existing = mergedSecuritySchemes[schemeName];
      if (!existing) {
        mergedSecuritySchemes[schemeName] = deepClone(schemeDef);
        schemeRenameMap.set(schemeName, schemeName);
      } else if (
        canonicalStringify(existing) === canonicalStringify(schemeDef)
      ) {
        schemeRenameMap.set(schemeName, schemeName);
      } else {
        const prefixed = `${source.key}_${schemeName}`;
        mergedSecuritySchemes[prefixed] = deepClone(schemeDef);
        schemeRenameMap.set(schemeName, prefixed);
      }
    }

    // 2b. Component rename map for collisions
    const refMap = new Map<string, string>();
    const perServiceComponentRename = new Map<string, Map<string, string>>();
    for (const section of COMPONENT_SECTIONS) {
      const renameMap = new Map<string, string>();
      perServiceComponentRename.set(section, renameMap);
      const bucket = rawComponents[section];
      if (!isRecord(bucket)) continue;
      for (const name of Object.keys(bucket)) {
        const owners = sectionOwners[section].get(name);
        const finalName =
          owners && owners.size > 1 ? `${source.tag}_${name}` : name;
        renameMap.set(name, finalName);
        if (finalName !== name) {
          refMap.set(
            `#/components/${section}/${name}`,
            `#/components/${section}/${finalName}`,
          );
        }
      }
    }

    // 2c. Filter and transform paths
    const rawPaths = isRecord(spec['paths']) ? spec['paths'] : {};
    const serviceUsedRefs = new Set<string>();

    for (const [routePath, rawPathItem] of Object.entries(rawPaths)) {
      if (!isRecord(rawPathItem)) continue;

      const rewrittenPathItem = rewriteRefs(rawPathItem, refMap);
      if (!isRecord(rewrittenPathItem)) continue;

      for (const [method, rawOperation] of Object.entries(rewrittenPathItem)) {
        const lowerMethod = method.toLowerCase();
        if (!HTTP_METHODS.has(lowerMethod) || !isRecord(rawOperation)) {
          continue;
        }

        if (!isIncludedGatewayOperation(source, lowerMethod, routePath)) {
          skipped.push({
            service: source.key,
            method: lowerMethod.toUpperCase(),
            path: routePath,
            reason: routePath.startsWith('/health')
              ? 'Upstream health probe not exposed through gateway'
              : 'Not matched in gateway ROUTE_TABLE',
          });
          continue;
        }

        const operation = deepClone(rawOperation);

        // Enforce service-level tag grouping
        operation['tags'] = [source.tag];

        // Make operationId unique across services
        const baseOpId =
          typeof operation['operationId'] === 'string' &&
          operation['operationId'].length > 0
            ? operation['operationId']
            : `${lowerMethod}_${routePath.replace(/[^a-zA-Z0-9]+/g, '_')}`;
        let candidateOpId = `${source.key}_${baseOpId}`;
        let suffix = 2;
        while (usedOperationIds.has(candidateOpId)) {
          candidateOpId = `${source.key}_${baseOpId}_${suffix}`;
          suffix += 1;
        }
        usedOperationIds.add(candidateOpId);
        operation['operationId'] = candidateOpId;

        // Remap security scheme names if any diverged
        if (Array.isArray(operation['security'])) {
          operation['security'] = operation['security'].map((secReq) => {
            if (!isRecord(secReq)) return secReq;
            const mapped: JsonObject = {};
            for (const [key, scopes] of Object.entries(secReq)) {
              mapped[schemeRenameMap.get(key) ?? key] = scopes;
            }
            return mapped;
          });
        }

        const targetPathItem = isRecord(mergedPaths[routePath])
          ? (mergedPaths[routePath] as JsonObject)
          : {};

        if (
          Array.isArray(rewrittenPathItem['parameters']) &&
          !targetPathItem['parameters']
        ) {
          targetPathItem['parameters'] = deepClone(
            rewrittenPathItem['parameters'],
          );
          collectReferencedComponentRefs(
            targetPathItem['parameters'],
            serviceUsedRefs,
          );
        }

        targetPathItem[lowerMethod] = operation;
        mergedPaths[routePath] = targetPathItem;
        countsByTag[source.tag] = (countsByTag[source.tag] ?? 0) + 1;
        collectReferencedComponentRefs(operation, serviceUsedRefs);
      }
    }

    // 2d. Copy only components referenced by kept paths (transitively)
    const serviceRewrittenComponents: Record<string, JsonObject> = {};
    for (const section of COMPONENT_SECTIONS) {
      const bucket = rawComponents[section];
      const outBucket: JsonObject = {};
      if (isRecord(bucket)) {
        const renameMap = perServiceComponentRename.get(section)!;
        for (const [origName, def] of Object.entries(bucket)) {
          const finalName = renameMap.get(origName) ?? origName;
          outBucket[finalName] = rewriteRefs(def, refMap) as JsonObject;
        }
      }
      serviceRewrittenComponents[section] = outBucket;
    }

    const queue = Array.from(serviceUsedRefs);
    const visitedRefs = new Set<string>();
    while (queue.length > 0) {
      const ref = queue.pop()!;
      if (visitedRefs.has(ref)) continue;
      visitedRefs.add(ref);
      const match = /^#\/components\/([^/]+)\/(.+)$/.exec(ref);
      if (!match) continue;
      const [, section, name] = match;
      const def = serviceRewrittenComponents[section]?.[name];
      if (!def) continue;
      mergedComponents[section][name] = deepClone(def);
      const nestedRefs = new Set<string>();
      collectReferencedComponentRefs(def, nestedRefs);
      for (const nested of nestedRefs) {
        if (!visitedRefs.has(nested)) queue.push(nested);
      }
    }
  }

  // 3. Add gateway's own public health endpoints
  mergedPaths['/health/live'] = {
    get: {
      tags: ['Gateway'],
      operationId: 'gateway_HealthController_live',
      summary: 'Gateway liveness probe',
      parameters: [],
      responses: {
        '200': { description: 'Gateway process is alive' },
      },
    },
  };
  mergedPaths['/health/ready'] = {
    get: {
      tags: ['Gateway'],
      operationId: 'gateway_HealthController_ready',
      summary: 'Gateway readiness probe (JWKS + Redis)',
      parameters: [],
      responses: {
        '200': { description: 'Gateway dependencies are ready' },
        '503': { description: 'Gateway dependencies are not ready' },
      },
    },
  };
  countsByTag['Gateway'] = 2;

  const finalComponents: JsonObject = {};
  for (const section of COMPONENT_SECTIONS) {
    if (Object.keys(mergedComponents[section]).length > 0) {
      finalComponents[section] = mergedComponents[section];
    }
  }
  if (Object.keys(mergedSecuritySchemes).length > 0) {
    finalComponents['securitySchemes'] = mergedSecuritySchemes;
  }

  const tags = [
    ...SERVICE_SOURCES.map((s) => ({
      name: s.tag,
      description: s.description,
    })),
    {
      name: 'Gateway',
      description: 'API Gateway liveness and readiness probes.',
    },
  ];

  const rawDocument: JsonObject = {
    openapi: '3.0.0',
    info: {
      title: 'ChaloBhaage API Gateway — Unified API',
      description:
        'Unified OpenAPI specification for ChaloBhaage microservices routed through api-gateway.',
      version: '1.0.0',
    },
    servers: [
      {
        url: gatewayUrl,
        description: 'ChaloBhaage API Gateway',
      },
    ],
    tags,
    paths: mergedPaths,
    components: finalComponents,
  };

  const document = sortKeysDeterministic(rawDocument) as JsonObject;
  return { document, countsByTag, skipped };
}

export async function checkCommittedOpenApiSpec(
  targetPath = path.resolve(__dirname, '../openapi.json'),
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!fs.existsSync(targetPath)) {
    return {
      ok: false,
      reason: 'openapi.json is out of date, run npm run openapi:build',
    };
  }

  const { document } = await buildMergedOpenApiDocument({
    preferLive: false,
    allowLiveFallback: false,
    gatewayUrl: 'http://localhost:3000',
  });

  const expected = `${JSON.stringify(document, null, 2)}\n`;
  const existing = fs.readFileSync(targetPath, 'utf8').replace(/\r\n/g, '\n');

  if (existing !== expected) {
    return {
      ok: false,
      reason: 'openapi.json is out of date, run npm run openapi:build',
    };
  }

  return { ok: true };
}

async function validateWithSwaggerParser(document: JsonObject): Promise<void> {
  const { default: SwaggerParser } = await import('@apidevtools/swagger-parser');
  await SwaggerParser.validate(deepClone(document) as never);
}

async function main(): Promise<void> {
  const preferLive = process.argv.includes('--live');
  const isCheck = process.argv.includes('--check');
  const skipValidate = process.argv.includes('--no-validate');
  const outPath = path.resolve(__dirname, '../openapi.json');

  if (isCheck) {
    const result = await checkCommittedOpenApiSpec(outPath);
    if (!result.ok) {
      console.error(result.reason);
      process.exit(1);
    }
    if (!skipValidate) {
      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8')) as JsonObject;
      await validateWithSwaggerParser(parsed);
    }
    console.log('api-gateway/openapi.json is up to date and valid.');
    return;
  }

  const { document, countsByTag, skipped } = await buildMergedOpenApiDocument({
    preferLive,
    allowLiveFallback: true,
  });

  if (!skipValidate) {
    await validateWithSwaggerParser(document);
  }

  const formatted = `${JSON.stringify(document, null, 2)}\n`;
  fs.writeFileSync(outPath, formatted, 'utf8');
  console.log(`Wrote merged OpenAPI spec to ${outPath}`);
  console.log('Operations by tag:', JSON.stringify(countsByTag));
  console.log(`Skipped ${skipped.length} non-gateway/health operations.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Failed to build merged OpenAPI specification:', err);
    process.exit(1);
  });
}
