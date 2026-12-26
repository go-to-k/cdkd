import type { ConsoleLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  attachWebSocketServer,
  handleManagementRequest,
  type AttachedWebSocketServer,
} from '../../../local/websocket-server.js';
import { buildMgmtEndpointEnvUrl } from '../../../local/websocket-mgmt-api.js';
import {
  HOST_GATEWAY_MIN_VERSION,
  probeHostGatewaySupport,
} from '../../../local/docker-version.js';
import type { ContainerSpec, ContainerPool } from '../../../local/container-pool.js';
import {
  startApiServer,
  type ServerState,
  type MtlsServerConfig,
} from '../../../local/http-server.js';
import { groupRoutesByServer } from '../../../local/api-server-grouping.js';
import { createAuthorizerCache, type AuthorizerCache } from '../../../local/authorizer-cache.js';
import type { JwksCache } from '../../../local/cognito-jwt.js';
import type { CredentialsLoader } from '../../../local/sigv4-verify.js';
import type {
  LocalStartApiOptions,
  NextStateMaterial,
  BootedApiServer,
  BootedWebSocketServer,
} from './types.js';
import { perStack, groupStackName } from './served-lambdas.js';
import {
  filterSpecsForGroup,
  corsConfigForGroup,
  warnUnsupportedWebSocketApis,
  filterSpecsForWebSocketApi,
} from './servers.js';
import { resolveMtlsConfig } from './flags.js';
import { warnUnenforcedMutualTls } from './startup-warnings.js';

export async function bootServers({
  options,
  logger,
  initialMaterial,
  buildPool,
  authorizerCaches,
  jwksCache,
  jwksWarnedAt,
  sigV4CredentialsLoader,
  sigV4WarnedForeignIds,
}: {
  options: LocalStartApiOptions;
  logger: ConsoleLogger;
  initialMaterial: NextStateMaterial;
  buildPool: (specs: Map<string, ContainerSpec>) => ContainerPool;
  authorizerCaches: Map<string, AuthorizerCache>;
  jwksCache: JwksCache;
  jwksWarnedAt: Map<string, number>;
  sigV4CredentialsLoader: CredentialsLoader;
  sigV4WarnedForeignIds: Set<string>;
}): Promise<{ servers: BootedApiServer[]; wsServers: BootedWebSocketServer[] }> {
  let maxTimeoutSec = 0;
  for (const spec of initialMaterial.specs.values()) {
    if (spec.lambda.timeoutSec > maxTimeoutSec) maxTimeoutSec = spec.lambda.timeoutSec;
  }
  const rieTimeoutMs = Math.max(30_000, maxTimeoutSec * 2 * 1000);

  const basePort = parseInt(options.port, 10);
  if (!Number.isFinite(basePort) || basePort < 0 || basePort > 65535) {
    throw new Error(`--port must be 0..65535 (got ${options.port}).`);
  }

  const mtlsConfig: MtlsServerConfig | undefined = resolveMtlsConfig(options);
  if (mtlsConfig) {
    logger.info(
      'mTLS enabled: client certificates required (chain check against --mtls-truststore at TLS handshake).'
    );
  }
  if (!mtlsConfig) warnUnenforcedMutualTls(initialMaterial.stacks);

  const initialGroups = groupRoutesByServer(initialMaterial.routes);
  const servers: BootedApiServer[] = [];
  let nextPort = basePort;
  for (const group of initialGroups) {
    const groupSpecs = filterSpecsForGroup(group, initialMaterial);
    const groupPool = buildPool(groupSpecs);
    const groupState: ServerState = {
      routes: group.routes,
      pool: groupPool,
      corsConfigByApiId: corsConfigForGroup(group, initialMaterial),
    };
    if (options.warm) {
      logger.info(`Pre-warming ${groupSpecs.size} container(s) for ${group.displayName}...`);
      const handles = await Promise.allSettled(
        [...groupSpecs.keys()].map((id) => groupPool.acquire(id))
      );
      for (const result of handles) {
        if (result.status === 'fulfilled') {
          groupPool.release(result.value);
        } else {
          logger.warn(
            `Pre-warm failed for one Lambda in ${group.displayName} (cold start cost will apply on first request): ${describeAwsFailure(result.reason).detail}`
          );
        }
      }
    }
    const sigV4Region = canonicalizeRegion(options.region);
    const defaultRegion = canonicalizeRegion(
      options.region ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'] ?? undefined
    );
    const started = await startApiServer({
      state: groupState,
      rieTimeoutMs,
      host: options.host,
      ...(mtlsConfig && { mtls: mtlsConfig }),
      port: basePort === 0 ? 0 : nextPort,
      authorizerCache: perStack(
        authorizerCaches,
        groupStackName(group, initialMaterial.stacks),
        createAuthorizerCache
      ),
      jwksCache,
      jwksWarnedAt,
      sigV4CredentialsLoader,
      sigV4WarnedForeignIds,
      sigV4Strict: options.strictSigv4 === true,
      ...(defaultRegion && { defaultRegion }),
      ...(sigV4Region !== undefined && { sigV4Region }),
    });
    servers.push({ group, server: started });
    if (basePort !== 0) nextPort += 1;
  }

  const wsServers: BootedWebSocketServer[] = [];
  const initialWsApis = initialMaterial.webSocketApis ?? [];
  warnUnsupportedWebSocketApis(initialWsApis, logger);

  const attachableWsApis = initialWsApis.filter((api) => !api.unsupported);
  if (attachableWsApis.length > 0) {
    const probe = await probeHostGatewaySupport();
    if (!probe.supported) {
      throw new Error(
        `cdkd local start-api requires Docker ${HOST_GATEWAY_MIN_VERSION.major}.${HOST_GATEWAY_MIN_VERSION.minor}+ ` +
          `for WebSocket API support (--add-host=host.docker.internal:host-gateway needs the 20.10 host-gateway alias). ` +
          `Detected server version: ${probe.rawVersion || '<empty — daemon unreachable or output stripped>'}. ` +
          `Upgrade Docker, or remove the WebSocket API from this app to fall back to HTTP-only start-api.`
      );
    }
    if (probe.parsed === null) {
      logger.warn(
        `Docker server version "${probe.rawVersion}" did not match the canonical "<major>.<minor>" shape; ` +
          `assuming host-gateway support. If WebSocket containers fail to reach the local server, ` +
          `verify your Docker-compatible CLI honors --add-host=host.docker.internal:host-gateway.`
      );
    }
  }

  for (const api of initialWsApis) {
    if (api.unsupported) continue;
    const wsSpecs = filterSpecsForWebSocketApi(api, initialMaterial);
    if (wsSpecs.size === 0) {
      logger.warn(
        `WebSocket API ${api.declaredAt}: no resolvable Lambda backing routes; skipping.`
      );
      continue;
    }
    const wsPool = buildPool(wsSpecs);
    const wsState: ServerState = {
      routes: [],
      pool: wsPool,
      corsConfigByApiId: new Map(),
    };
    const wsApiPath = `/${api.stage}`;
    let registryRef: AttachedWebSocketServer | undefined;
    const started = await startApiServer({
      state: wsState,
      rieTimeoutMs,
      host: options.host,
      port: basePort === 0 ? 0 : nextPort,
      authorizerCache: perStack(authorizerCaches, api.apiStackName, createAuthorizerCache),
      jwksCache,
      jwksWarnedAt,
      sigV4WarnedForeignIds,
      sigV4Strict: options.strictSigv4 === true,
      preDispatch: async (req, res) => {
        if (!registryRef) return false;
        return handleManagementRequest(req, res, registryRef.registry);
      },
    });
    const attached = attachWebSocketServer({
      httpServer: started.server,
      pool: wsPool,
      rieTimeoutMs,
      apis: [{ api, apiPath: wsApiPath }],
    });
    registryRef = attached;

    // Set env before the first container starts; the endpoint needs `/<stage>`, as the AWS one
    // has.
    const mgmtEndpoint = buildMgmtEndpointEnvUrl('host.docker.internal', started.port, api.stage);
    const hostGatewayMapping: { host: string; ip: string }[] = [
      { host: 'host.docker.internal', ip: 'host-gateway' },
    ];
    for (const spec of wsSpecs.values()) {
      spec.env['AWS_ENDPOINT_URL_APIGATEWAYMANAGEMENTAPI'] = mgmtEndpoint;
      // cdkd-local-env-identity: AWS's own documentation-example key, a
      // PLACEHOLDER so the SDK will instantiate against the local management
      // endpoint. It is not an identity at all and names no real principal, and
      // the guard keeps it from displacing whatever the caller's own identity
      // put there.
      if (!spec.env['AWS_ACCESS_KEY_ID']) {
        spec.env['AWS_ACCESS_KEY_ID'] = 'AKIAIOSFODNN7EXAMPLE';
        spec.env['AWS_SECRET_ACCESS_KEY'] = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
      }
      if (!spec.env['AWS_REGION']) {
        spec.env['AWS_REGION'] = canonicalizeRegion(
          options.region ??
            process.env['AWS_REGION'] ??
            process.env['AWS_DEFAULT_REGION'] ??
            'us-east-1'
        );
      }
      const merged = [...(spec.extraHosts ?? []), ...hostGatewayMapping];
      spec.extraHosts = merged;
    }

    wsServers.push({ api, server: started, attached, apiPath: wsApiPath });
    if (basePort !== 0) nextPort += 1;
  }
  return { servers, wsServers };
}
