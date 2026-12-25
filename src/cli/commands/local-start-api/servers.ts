import { displayIdent, displaySafe } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { DiscoveredRoute } from '../../../local/route-discovery.js';
import type { DiscoveredWebSocketApi } from '../../../local/websocket-route-discovery.js';
import { warnSsrfRiskyUri } from '../../../local/rest-v1-integrations.js';
import type { ContainerSpec } from '../../../local/container-pool.js';
import type { ApiServerGroup } from '../../../local/api-server-grouping.js';
import {
  buildCorsConfigByApiId,
  buildCorsConfigFromCloudFrontChain,
  type CorsConfig,
} from '../../../local/cors-handler.js';
import {
  attachStageContext,
  buildStageMap,
  type ResolvedStage,
} from '../../../local/stage-resolver.js';
import type { RouteWithAuth } from '../../../local/authorizer-resolver.js';
import { formatAuthority } from '../../../utils/url-authority.js';
import type { NextStateMaterial, BootedApiServer } from './types.js';
import {
  routeStackName,
  reachedLambdas,
  lambdaOwners,
  servedLambdaKey,
  servedLambdaKeyFor,
  groupStackName,
} from './served-lambdas.js';
import { writeStdout } from '../../../utils/terminal-write.js';

function printRouteTable(routes: readonly RouteWithAuth[]): void {
  // Template values (PathPart, RouteKey, Uri, hierarchical ids): sanitize before measuring widths.
  const rows = routes
    .map(({ route: r }) => ({
      method: displaySafe(r.method),
      path: displaySafe(r.pathPattern),
      target: routeTargetLabel(r),
      source:
        r.source === 'http-api'
          ? 'HTTP API'
          : r.source === 'rest-v1'
            ? `REST v1, stage ${displayIdent(r.stage)}`
            : 'Function URL',
    }))
    .sort((a, b) => {
      if (a.path !== b.path) return a.path.localeCompare(b.path);
      return a.method.localeCompare(b.method);
    });
  const methodWidth = Math.max(...rows.map((r) => r.method.length), 6);
  const pathWidth = Math.max(...rows.map((r) => r.path.length), 8);
  writeStdout('Discovered routes:\n');
  for (const r of rows) {
    writeStdout(
      `  ${r.method.padEnd(methodWidth)}  ${r.path.padEnd(pathWidth)}  to ${r.target}  (${r.source})\n`
    );
  }
  writeStdout('\n');
}

function routeTargetLabel(r: DiscoveredRoute): string {
  if (r.mockCors) return '[MOCK CORS preflight]';
  if (r.unsupported) return '[501 Not Implemented]';
  if (r.serviceIntegration) return `[${displaySafe(r.serviceIntegration.subtype)}]`;
  if (r.restV1Integration) return formatRestV1IntegrationLabel(r.restV1Integration);
  return displaySafe(r.lambdaLogicalId);
}

function formatRestV1IntegrationLabel(
  integration: NonNullable<DiscoveredRoute['restV1Integration']>
): string {
  switch (integration.kind) {
    case 'mock':
      return '[MOCK]';
    case 'http-proxy':
      return `[HTTP_PROXY ${displaySafe(integration.uri)}]`;
    case 'http':
      return `[HTTP ${displaySafe(integration.uri)}]`;
    case 'aws-lambda':
      return `${displaySafe(integration.lambdaLogicalId)} [AWS]`;
  }
}

/**
 * Attach each route's Stage (`stage`, `stageVariables`) from its OWN stack's
 * Stage map (#5181), so two stacks reusing an API construct id each serve
 * their own Stage. Returns the APIs with no Stage named `stageOverride` (empty
 * without one), stack-qualified when more than one stack is served.
 *
 * @internal exported for unit tests.
 */
export function attachStageContextPerStack(
  stacks: readonly StackInfo[],
  routes: DiscoveredRoute[],
  stageOverride: string | undefined
): Set<string> {
  const missingApis = new Set<string>();
  for (const stack of stacks) {
    const stageMap: Map<string, ResolvedStage> = buildStageMap(stack.template, stageOverride);
    const own = routes.filter((r) => routeStackName(r, stacks) === stack.stackName);
    if (stageOverride) {
      for (const r of own) {
        if (!r.apiLogicalId || stageMap.has(r.apiLogicalId)) continue;
        missingApis.add(
          stacks.length > 1 ? `${stack.stackName}:${r.apiLogicalId}` : r.apiLogicalId
        );
      }
    }
    attachStageContext(own, stageMap);
  }
  return missingApis;
}

/**
 * The per-API CORS config of each stack, keyed by stack name (#5181). Within
 * a stack: HTTP API v2 `CorsConfiguration`, a Function URL's own `Cors`
 * (#644), and CORS borrowed from a fronting CloudFront
 * ResponseHeadersPolicy (#646), the Function URL's own winning.
 *
 * @internal exported for unit tests.
 */
export function buildCorsConfigByStack(
  stacks: readonly StackInfo[]
): Map<string, Map<string, CorsConfig>> {
  const out = new Map<string, Map<string, CorsConfig>>();
  for (const stack of stacks) {
    const corsConfigByApiId = new Map<string, CorsConfig>();
    for (const [k, v] of buildCorsConfigFromCloudFrontChain(stack.template)) {
      corsConfigByApiId.set(k, v);
    }
    for (const [k, v] of buildCorsConfigByApiId(stack.template)) corsConfigByApiId.set(k, v);
    out.set(stack.stackName, corsConfigByApiId);
  }
  return out;
}

/**
 * Build one container spec per reached Lambda, keyed by
 * {@link servedLambdaKey} and resolved against the route's own stack
 * (#5181): two stacks reusing a construct id get one spec each. `build`
 * receives the owning stack alone, or every served stack when the Lambda has
 * no single owner, so the resolver names the miss or the ambiguity; `index`
 * counts the specs built so far (the `--debug-port-base` offset).
 *
 * @internal exported for unit tests.
 */
export async function buildServedLambdaSpecs(
  stacks: StackInfo[],
  routes: readonly DiscoveredRoute[],
  routesWithAuth: readonly RouteWithAuth[],
  webSocketApis: readonly DiscoveredWebSocketApi[],
  build: (args: { logicalId: string; stacks: StackInfo[]; index: number }) => Promise<ContainerSpec>
): Promise<Map<string, ContainerSpec>> {
  const specs = new Map<string, ContainerSpec>();
  for (const ref of reachedLambdas(routes, routesWithAuth, webSocketApis)) {
    const owners = lambdaOwners(ref, stacks);
    const key =
      owners.length === 1 ? servedLambdaKey(owners[0]!.stackName, ref.logicalId) : undefined;
    if (key !== undefined && specs.has(key)) continue;
    const spec = await build({
      logicalId: ref.logicalId,
      stacks: owners.length === 1 ? owners : stacks,
      index: specs.size,
    });
    specs.set(key ?? ref.logicalId, spec);
  }
  return specs;
}

/**
 * Filter the global Lambda spec map to just the Lambdas reachable from
 * one API server group. The container pool for that server is built
 * from this filtered map so per-API authorizer Lambdas + route
 * handlers stay scoped to their owning server — disposing one server's
 * pool on shutdown does NOT touch another server's still-warm
 * containers.
 *
 * Also includes any authorizer Lambdas attached to the group's routes
 * (a Lambda authorizer is a Lambda the pool needs to know about, even
 * though no route directly handles `lambdaLogicalId === auth.lambdaLogicalId`).
 *
 * @internal exported for unit tests.
 */
export function filterSpecsForGroup(
  group: ApiServerGroup,
  material: Pick<NextStateMaterial, 'specs' | 'stacks'>
): Map<string, ContainerSpec> {
  const out = new Map<string, ContainerSpec>();
  const add = (stackName: string | undefined, logicalId: string): void => {
    if (out.has(logicalId)) return;
    const key = servedLambdaKeyFor({ stackName, logicalId }, material.stacks);
    const spec = key === undefined ? undefined : material.specs.get(key);
    if (spec) out.set(logicalId, spec);
  };
  for (const rwa of group.routes) {
    add(rwa.route.apiStackName, rwa.route.lambdaLogicalId);
    const auth = rwa.authorizer;
    if (auth && (auth.kind === 'lambda-token' || auth.kind === 'lambda-request')) {
      add(rwa.route.apiStackName, auth.lambdaLogicalId);
    }
  }
  return out;
}

/**
 * {@link filterSpecsForGroup} for one WebSocket API: its routes' Lambdas,
 * keyed by the bare id the WebSocket server dispatches on, each spec looked
 * up by the route's own stack (#5181).
 *
 * @internal exported for unit tests.
 */
export function filterSpecsForWebSocketApi(
  api: DiscoveredWebSocketApi,
  material: Pick<NextStateMaterial, 'specs' | 'stacks'>
): Map<string, ContainerSpec> {
  const out = new Map<string, ContainerSpec>();
  for (const r of api.routes) {
    const ref = { stackName: r.lambdaStackName, logicalId: r.targetLambdaLogicalId };
    const key = servedLambdaKeyFor(ref, material.stacks);
    const spec = key === undefined ? undefined : material.specs.get(key);
    if (spec) out.set(r.targetLambdaLogicalId, spec);
  }
  return out;
}

/**
 * The per-API CORS map of a server's own stack (#5181): one server is one API
 * of one stack, so two stacks reusing an API construct id keep their own CORS.
 *
 * @internal exported for unit tests.
 */
export function corsConfigForGroup(
  group: ApiServerGroup,
  material: Pick<NextStateMaterial, 'corsConfigByStack' | 'stacks'>
): Map<string, CorsConfig> {
  const stackName = groupStackName(group, material.stacks);
  return (
    (stackName === undefined ? undefined : material.corsConfigByStack.get(stackName)) ?? new Map()
  );
}

export function printPerServerRouteTables(servers: readonly BootedApiServer[]): void {
  for (const { group, server } of servers) {
    writeStdout(
      // cdkd-raw-beside-safe: the authority is the operator's --host and the bound port
      `\n${displaySafe(group.displayName)}  (http://${formatAuthority(server.host, server.port)})\n`
    );
    printRouteTable(group.routes);
  }
}

export function warnUnsupportedRoutes(
  routes: readonly DiscoveredRoute[],
  logger: ReturnType<typeof getLogger>
): number {
  const unsupported = routes.filter((r) => r.unsupported);
  if (unsupported.length === 0) return 0;
  logger.warn(
    `${unsupported.length} route(s) will respond HTTP 501 Not Implemented when hit (boot continued):`
  );
  for (const r of unsupported) {
    logger.warn(`  - ${r.method} ${r.pathPattern}: ${r.unsupported!.reason}`);
  }
  return unsupported.length;
}

export function warnUnsupportedWebSocketApis(
  apis: readonly DiscoveredWebSocketApi[],
  logger: ReturnType<typeof getLogger>
): number {
  const unsupported = apis.filter((api) => api.unsupported);
  if (unsupported.length === 0) return 0;
  logger.warn(
    `${unsupported.length} WebSocket API(s) will NOT accept upgrade requests (boot continued):`
  );
  for (const api of unsupported) {
    logger.warn(`  - ${api.declaredAt}: ${api.unsupported!.reason}`);
  }
  return unsupported.length;
}

export function warnSsrfRiskyIntegrations(
  routes: readonly DiscoveredRoute[],
  logger: ReturnType<typeof getLogger>
): void {
  const seen = new Set<string>();
  for (const r of routes) {
    const integ = r.restV1Integration;
    if (!integ) continue;
    if (integ.kind !== 'http' && integ.kind !== 'http-proxy') continue;
    if (seen.has(integ.uri)) continue;
    seen.add(integ.uri);
    warnSsrfRiskyUri(integ.uri, `${r.method} ${r.pathPattern}`, (msg) => logger.warn(msg));
  }
}
