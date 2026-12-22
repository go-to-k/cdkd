export interface LocalInvokeOptions {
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
  event?: string;
  eventStdin?: boolean;
  envVars?: string;
  pull: boolean;
  build: boolean;
  debugPort?: string;
  containerHost: string;
  assumeRole?: string | boolean;
  emulateRoleVia?: string;
  layerRoleArn?: string;
  ecrRoleArn?: string;
  fromState: boolean;
  fromCfnStack?: string | boolean;
  stateBucket?: string;
  statePrefix: string;
  stackRegion?: string;
  /**
   * Unfolded `--stack-region`, only for the state-record match; never pass it to an SDK client or
   * endpoint.
   */
  rawStackRegion?: string;
}
