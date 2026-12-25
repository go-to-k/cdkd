import type { HostPortOverrides } from '../../../local/ecs-task-runner/host-ports.js';

export interface LocalRunTaskOptions {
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
  cluster: string;
  envVars?: string;
  containerHost: string;
  hostPort?: HostPortOverrides;
  assumeTaskRole?: string | boolean;
  emulateRoleVia?: string;
  pull: boolean;
  ecrRoleArn?: string;
  platform?: string;
  keepRunning: boolean;
  detach: boolean;
  json?: boolean;
  wait?: boolean;
  waitTimeout?: number;
  fromState: boolean;
  fromCfnStack?: string | boolean;
  stateBucket?: string;
  statePrefix: string;
  stackRegion?: string;
  /**
   * Unfolded `--stack-region`, only for the state-record match and bootstrap marker-key probe;
   * never for SDK clients.
   */
  rawStackRegion?: string;
  /**
   * Unfolded `AWS_REGION` / `AWS_DEFAULT_REGION`, only for the bootstrap marker-key probe; never
   * for SDK clients.
   */
  rawEnvRegion?: string;
  imageOverride?: string[];
  imageBuildArg?: string[];
  imageBuildSecret?: string[];
  imageTarget?: string | string[];
  imageContext?: string | string[];
  interactiveOverrides?: boolean;
  strictOverrides?: boolean;
}
