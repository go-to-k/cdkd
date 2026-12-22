export interface CdkdConfig {
  app: string;

  stateBucket: string;

  statePrefix?: string;

  stack?: string;

  region?: string;

  profile?: string;

  concurrency?: number;

  verbose?: boolean;

  dryRun?: boolean;

  output?: string;
}

export interface DeployOptions {
  stackName: string;

  template: string;

  stateBackend: StateBackendConfig;

  concurrency: number;

  dryRun: boolean;

  skipAssets?: boolean;
}

export interface StateBackendConfig {
  bucket: string;

  prefix: string;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}
