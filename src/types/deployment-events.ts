/** Events are persisted to S3: never record resource properties (they may contain secrets). */

import { describeAwsFailure, safeStringify } from '../utils/aws-failure-text.js';

export type DeploymentRunCommand = 'deploy' | 'destroy' | 'rollback';

export type DeploymentRunResult = 'SUCCEEDED' | 'FAILED';

/** `UNKNOWN`: the run has no terminal event; never report it as `FAILED`. */
export type DeploymentRunSummaryResult = DeploymentRunResult | 'UNKNOWN';

export type DeploymentResourceOperation = 'CREATE' | 'UPDATE' | 'DELETE';

/**
 * RESOURCE_SKIPPED means the named resource was NOT destroyed; RESOURCE_GUARD_INDETERMINATE means
 * a guard gave no verdict and cdkd proceeded.
 */
export type DeploymentEventType =
  | 'RUN_STARTED'
  | 'RUN_FINISHED'
  | 'RESOURCE_STARTED'
  | 'RESOURCE_SUCCEEDED'
  | 'RESOURCE_FAILED'
  | 'RESOURCE_RETAINED'
  | 'RESOURCE_SKIPPED'
  | 'RESOURCE_GUARD_INDETERMINATE'
  | 'ROLLBACK_STARTED'
  | 'ROLLBACK_RESOURCE_SUCCEEDED'
  | 'ROLLBACK_RESOURCE_FAILED'
  | 'ROLLBACK_RESOURCE_SKIPPED'
  | 'ROLLBACK_FINISHED';

export interface DeploymentEventError {
  name: string;
  message: string;
  awsErrorCode?: string;
  requestId?: string;
  /**
   * True only when every line break in `message` is cdkd's own; otherwise `cdkd events` folds it
   * to one line so it cannot forge rows.
   */
  ownLines?: boolean;
}

/**
 * What `cdkd diagnose` looks up for a failed resource. Persisted: ids only, checked by
 * `diagnosisTargetOf`, never any other property.
 */
export type DiagnosisTarget =
  | { kind: 'ecs-service'; cluster?: string; service?: string; taskDefinition?: string }
  | { kind: 'custom-resource'; functionArn: string };

export interface DeploymentEvent {
  timestamp: string;
  eventType: DeploymentEventType;
  stackName: string;
  command?: DeploymentRunCommand;
  region?: string;
  cdkdVersion?: string;
  result?: DeploymentRunResult;
  operation?: DeploymentResourceOperation;
  logicalId?: string;
  resourceType?: string;
  /**
   * On SKIPPED and rollback rows this is the surviving resource's id; leave it unset on a clean
   * revert, where the resource was deleted.
   */
  physicalId?: string;
  provisionedBy?: 'sdk' | 'cc-api';
  durationMs?: number;
  counts?: {
    created: number;
    updated: number;
    deleted: number;
    failed?: number;
    skipped?: number;
  };
  guard?: string;
  reason?: string;
  error?: DeploymentEventError;
  /** On a RESOURCE_FAILED row of a type `cdkd diagnose` investigates. */
  diagnosisTarget?: DiagnosisTarget;
}

/** `record` must be synchronous and never throw. */
export interface DeploymentEventRecorder {
  record(event: Omit<DeploymentEvent, 'timestamp'>): void;
  readonly runId?: string;
}

export interface DeploymentRunSummary {
  runId: string;
  command: DeploymentRunCommand;
  cdkdVersion: string;
  startedAt: string;
  finishedAt: string;
  result: DeploymentRunSummaryResult;
  eventCount: number;
}

export const DEPLOYMENT_EVENTS_INDEX_VERSION = 1;

export interface DeploymentRunIndexFile {
  indexVersion: number;
  stackName: string;
  region: string;
  runs: DeploymentRunSummary[];
  lastModified: number;
}

export function extractDeploymentEventError(err: unknown): DeploymentEventError {
  if (!(err instanceof Error)) {
    return { name: 'UnknownError', message: safeStringify(err) };
  }
  // `summary`, not the raw message: AWS error text can name the caller's account and role, and
  // this copy is persisted.
  const result: DeploymentEventError = {
    name: err.name || 'Error',
    message: describeAwsFailure(err).summary,
  };
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current instanceof Error; depth++) {
    const maybeAws = current as Error & {
      $metadata?: { requestId?: string };
      Code?: string;
    };
    if (maybeAws.$metadata !== undefined) {
      const code = maybeAws.Code ?? maybeAws.name;
      if (code) result.awsErrorCode = code;
      if (maybeAws.$metadata.requestId) result.requestId = maybeAws.$metadata.requestId;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return result;
}
