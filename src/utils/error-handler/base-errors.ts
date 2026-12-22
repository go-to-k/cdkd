import { plainOrDescribed } from '../pasteable-command.js';
import { safeMsg } from '../display-safe.js';
import { markNotGone } from '../../provisioning/not-gone.js';
import { hasResourceTypeShape, TIMEOUT_FLAG_RESOURCE_TYPE } from '../resource-type-shape.js';

export class CdkdError extends Error {
  public readonly code: string;
  public readonly cause: Error | undefined;

  constructor(message: string, code: string, cause?: Error) {
    super(message);
    this.code = code;
    this.cause = cause;
    this.name = 'CdkdError';
    Object.setPrototypeOf(this, CdkdError.prototype);
  }
}

/** Pass no `cause`: `formatError` prints it, and STS error text may be AWS-authored. */
export class AccountIdUnavailableError extends CdkdError {
  constructor(message: string) {
    super(message, 'ACCOUNT_ID_UNAVAILABLE');
    this.name = 'AccountIdUnavailableError';
    Object.setPrototypeOf(this, AccountIdUnavailableError.prototype);
  }
}

export class StateError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'STATE_ERROR', cause);
    this.name = 'StateError';
    Object.setPrototypeOf(this, StateError.prototype);
  }
}

export class LockError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'LOCK_ERROR', cause);
    this.name = 'LockError';
    Object.setPrototypeOf(this, LockError.prototype);
  }
}

export class SynthesisError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'SYNTHESIS_ERROR', cause);
    this.name = 'SynthesisError';
    Object.setPrototypeOf(this, SynthesisError.prototype);
  }
}

export class DeployCancelledError extends CdkdError {
  constructor(message = 'Deployment cancelled by user') {
    super(message, 'DEPLOY_CANCELLED');
    this.name = 'DeployCancelledError';
    Object.setPrototypeOf(this, DeployCancelledError.prototype);
  }
}

/**
 * Read via `isSoftAbort`, not `instanceof`: `maskSecretsInError` rebuilds the error, keeping only
 * own properties such as `softAbort`.
 */
export class DeploymentNotApprovedError extends CdkdError {
  readonly softAbort = true;

  constructor(message: string) {
    super(message, 'DEPLOY_NOT_APPROVED');
    this.name = 'DeploymentNotApprovedError';
    Object.setPrototypeOf(this, DeploymentNotApprovedError.prototype);
  }
}

export function isSoftAbort(error: unknown): boolean {
  return error instanceof Error && (error as Error & { softAbort?: unknown }).softAbort === true;
}

export class AssetError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'ASSET_ERROR', cause);
    this.name = 'AssetError';
    Object.setPrototypeOf(this, AssetError.prototype);
  }
}

export class LocalInvokeBuildError extends CdkdError {
  constructor(message: string, cause?: Error) {
    super(message, 'LOCAL_INVOKE_BUILD_ERROR', cause);
    this.name = 'LocalInvokeBuildError';
    Object.setPrototypeOf(this, LocalInvokeBuildError.prototype);
  }
}

export class ProvisioningError extends CdkdError {
  public readonly resourceType: string;
  public readonly logicalId: string;
  public readonly physicalId: string | undefined;

  constructor(
    message: string,
    resourceType: string,
    logicalId: string,
    physicalId?: string,
    cause?: Error
  ) {
    super(message, 'PROVISIONING_ERROR', cause);
    this.resourceType = resourceType;
    this.logicalId = logicalId;
    this.physicalId = physicalId;
    this.name = 'ProvisioningError';
    Object.setPrototypeOf(this, ProvisioningError.prototype);
  }
}

export class ResourceTimeoutError extends CdkdError {
  public readonly logicalId: string;
  public readonly resourceType: string;
  public readonly region: string;
  public readonly elapsedMs: number;
  public readonly operation: 'CREATE' | 'UPDATE' | 'DELETE';
  public readonly timeoutMs: number;

  constructor(
    logicalId: string,
    resourceType: string,
    region: string,
    elapsedMs: number,
    operation: 'CREATE' | 'UPDATE' | 'DELETE',
    timeoutMs: number
  ) {
    const elapsedLabel = formatDuration(elapsedMs);
    const timeoutLabel = formatDuration(timeoutMs);
    // Template/state-derived id and type: print only in their real shape, or a line break could
    // forge an output row.
    const shownId = plainOrDescribed(logicalId, 'logical id');
    const shownType = hasResourceTypeShape(resourceType)
      ? resourceType
      : 'a resource type that is not printable as typed';
    const remedy =
      hasResourceTypeShape(resourceType) && TIMEOUT_FLAG_RESOURCE_TYPE.test(resourceType)
        ? safeMsg`slow ENI provisioning. Re-run with --resource-timeout ${resourceType}='<DURATION>'\n` +
          'to bump the budget for this resource type only, or --verbose to see the\n'
        : "slow ENI provisioning. Re-run with a larger --resource-timeout '<DURATION>',\n" +
          'or --verbose to see the\n';
    super(
      safeMsg`Resource ${shownId} (${shownType}) in ${region} timed out after ${timeoutLabel} during ${operation} (elapsed ${elapsedLabel}).\n` +
        'This may indicate a stuck Cloud Control polling loop, hung Custom Resource, or\n' +
        remedy +
        'underlying provider activity.',
      'RESOURCE_TIMEOUT'
    );
    // The logical id in the message can read as "NotFound"; mark it so a timed-out delete is not
    // treated as already deleted.
    markNotGone(this);
    this.logicalId = logicalId;
    this.resourceType = resourceType;
    this.region = region;
    this.elapsedMs = elapsedMs;
    this.operation = operation;
    this.timeoutMs = timeoutMs;
    this.name = 'ResourceTimeoutError';
    Object.setPrototypeOf(this, ResourceTimeoutError.prototype);
  }
}

function formatDuration(ms: number): string {
  if (ms < 60_000) {
    return `${Math.round(ms / 1000)}s`;
  }
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`;
}
