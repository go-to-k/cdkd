export interface LocalInvokeAgentCoreOptions {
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
  containerHost: string;
  platform?: string;
  ws?: boolean;
  sessionId?: string;
  bearerToken?: string;
  verifyAuth: boolean;
  sigv4?: boolean;
  assumeRole?: string | boolean;
  emulateRoleVia?: string;
  ecrRoleArn?: string;
  fromState: boolean;
  stateBucket?: string;
  statePrefix: string;
  fromCfnStack?: string | boolean;
  stackRegion?: string;
  /**
   * Unfolded `--stack-region`, used only to prefer an exactly-spelled state record; never pass it
   * to an SDK or endpoint.
   */
  rawStackRegion?: string;
  timeout: number;
  watch?: boolean;
}
