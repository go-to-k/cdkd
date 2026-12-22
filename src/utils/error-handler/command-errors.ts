import { CdkdError } from './base-errors.js';

export class RouteDiscoveryError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'ROUTE_DISCOVERY_ERROR', cause);
    this.name = 'RouteDiscoveryError';
    Object.setPrototypeOf(this, RouteDiscoveryError.prototype);
  }
}

export class StartApiServerError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'START_API_SERVER_ERROR', cause);
    this.name = 'StartApiServerError';
    Object.setPrototypeOf(this, StartApiServerError.prototype);
  }
}

export class LocalRunTaskError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'LOCAL_RUN_TASK_ERROR', cause);
    this.name = 'LocalRunTaskError';
    Object.setPrototypeOf(this, LocalRunTaskError.prototype);
  }
}

export class LocalStartServiceError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'LOCAL_START_SERVICE_ERROR', cause);
    this.name = 'LocalStartServiceError';
    Object.setPrototypeOf(this, LocalStartServiceError.prototype);
  }
}

export class MacroExpansionError extends CdkdError {
  readonly exitCode: number = 2;

  constructor(message: string, cause?: Error) {
    super(message, 'MACRO_EXPANSION_ERROR', cause);
    this.name = 'MacroExpansionError';
    Object.setPrototypeOf(this, MacroExpansionError.prototype);
  }
}
