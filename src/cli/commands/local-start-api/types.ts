import type { AssumeRoleOption } from '../../options.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { DiscoveredWebSocketApi } from '../../../local/websocket-route-discovery.js';
import type { AttachedWebSocketServer } from '../../../local/websocket-server.js';
import type { ContainerSpec } from '../../../local/container-pool.js';
import type { StartedApiServer } from '../../../local/http-server.js';
import type { ApiServerGroup } from '../../../local/api-server-grouping.js';
import type { CorsConfig } from '../../../local/cors-handler.js';
import type { RouteWithAuth } from '../../../local/authorizer-resolver.js';

export interface NextStateMaterial {
  routes: RouteWithAuth[];
  specs: Map<string, ContainerSpec>;
  corsConfigByStack: Map<string, Map<string, CorsConfig>>;
  webSocketApis?: readonly DiscoveredWebSocketApi[];
  stacks: readonly StackInfo[];
}

export interface LocalStartApiOptions {
  app?: string;
  output: string;
  verbose: boolean;
  region?: string;
  profile?: string;
  awsEmulator?: string | boolean;
  caBundle?: string;
  roleArn?: string;
  context?: string[];
  lookups?: boolean;
  port: string;
  host: string;
  stack?: string;
  warm: boolean;
  perLambdaConcurrency: string;
  pull: boolean;
  containerHost: string;
  debugPortBase?: string;
  envVars?: string;
  assumeRole?: AssumeRoleOption;
  emulateRoleVia?: string;
  assumeRoleAuto?: boolean;
  layerRoleArn?: string;
  watch: boolean;
  stage?: string;
  api?: string;
  fromState: boolean;
  /** `true` (bare `--from-cfn-stack`) means each routed stack's cdkd name is the CFn stack name. */
  fromCfnStack?: string | boolean;
  strictSigv4?: boolean;
  stateBucket?: string;
  statePrefix: string;
  stackRegion?: string;
  /**
   * Unfolded `--stack-region`, only for exact-spelling state-record matches; never pass it to an
   * SDK client or endpoint.
   */
  rawStackRegion?: string;
  mtlsTruststore?: string;
  mtlsCert?: string;
  mtlsKey?: string;
}

export interface BootedApiServer {
  group: ApiServerGroup;
  readonly server: StartedApiServer;
}

export interface BootedWebSocketServer {
  api: DiscoveredWebSocketApi;
  readonly server: StartedApiServer;
  readonly attached: AttachedWebSocketServer;
  readonly apiPath: string;
}
