import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { ContainerSpec, ContainerPool } from '../../../local/container-pool.js';
import type { ServerState } from '../../../local/http-server.js';
import { groupRoutesByServer } from '../../../local/api-server-grouping.js';
import type { NextStateMaterial, BootedApiServer } from './types.js';
import {
  filterSpecsForGroup,
  corsConfigForGroup,
  printPerServerRouteTables,
  warnUnsupportedRoutes,
  warnSsrfRiskyIntegrations,
} from './servers.js';

export async function reloadAllServers(args: {
  synthesizeAndBuild: () => Promise<NextStateMaterial>;
  servers: readonly BootedApiServer[];
  buildPool: (specs: Map<string, ContainerSpec>) => ContainerPool;
  logger: ReturnType<typeof getLogger>;
  isClosing?: () => boolean;
  retiredPoolDisposals?: Set<Promise<void>>;
}): Promise<void> {
  const { synthesizeAndBuild, servers, buildPool, logger, isClosing, retiredPoolDisposals } = args;
  let material: NextStateMaterial;
  try {
    material = await synthesizeAndBuild();
  } catch (err) {
    logger.warn(
      `cdk synth failed during reload; keeping previous version. (${describeAwsFailure(err).detail})`
    );
    return;
  }
  // A pool swapped in after shutdown began would never be disposed.
  if (isClosing?.()) return;
  const newGroups = groupRoutesByServer(material.routes);
  const newByKey = new Map(newGroups.map((g) => [g.serverKey, g] as const));
  const oldKeys = new Set(servers.map((s) => s.group.serverKey));
  const newKeys = new Set(newByKey.keys());

  const added = [...newKeys].filter((k) => !oldKeys.has(k));
  const removed = [...oldKeys].filter((k) => !newKeys.has(k));
  if (added.length > 0) {
    logger.warn(
      `Reload detected new API surface(s): ${added.join(', ')}. Restart 'cdkd local start-api' to serve them.`
    );
  }
  if (removed.length > 0) {
    logger.warn(
      `Reload detected removed API surface(s): ${removed.join(', ')}. Their servers will keep serving stale routes until restart.`
    );
  }

  for (const booted of servers) {
    const group = newByKey.get(booted.group.serverKey);
    if (!group) continue;
    const groupSpecs = filterSpecsForGroup(group, material);
    const newPool = buildPool(groupSpecs);
    const newState: ServerState = {
      routes: group.routes,
      pool: newPool,
      corsConfigByApiId: corsConfigForGroup(group, material),
    };
    const previousState = booted.server.setServerState(newState);
    booted.group = group;
    const disposal = previousState.pool.dispose().catch((err) => {
      logger.debug(
        `Previous pool dispose() failed for ${group.displayName}: ${describeAwsFailure(err).detail}`
      );
    });
    retiredPoolDisposals?.add(disposal);
    void disposal.then(() => retiredPoolDisposals?.delete(disposal));
  }

  printPerServerRouteTables(servers);
  const allRoutes = servers.flatMap((s) => s.group.routes.map((r) => r.route));
  warnUnsupportedRoutes(allRoutes, logger);
  warnSsrfRiskyIntegrations(allRoutes, logger);
}
