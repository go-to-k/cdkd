import { DeploymentEventsStore } from '../../state/deployment-events-store.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import {
  extractDeploymentEventError,
  type DeploymentRunCommand,
  type DeploymentRunResult,
} from '../../types/deployment-events.js';

export interface StartRunRecorderArgs {
  backend: S3StateBackend;
  stackName: string;
  region: string;
  command: DeploymentRunCommand;
  dryRun?: boolean;
  runId?: string;
  cdkdVersion?: string;
}

export function startRunRecorder(args: StartRunRecorderArgs): DeploymentEventsStore | undefined {
  if (args.dryRun) return undefined;
  const recorder = new DeploymentEventsStore(args.backend, {
    stackName: args.stackName,
    region: args.region,
    command: args.command,
    ...(args.runId !== undefined && { runId: args.runId }),
    ...(args.cdkdVersion !== undefined && { cdkdVersion: args.cdkdVersion }),
  });
  recorder.record({
    eventType: 'RUN_STARTED',
    stackName: args.stackName,
    command: args.command,
    region: args.region,
    cdkdVersion: recorder.cdkdVersion,
  });
  return recorder;
}

export interface RunCounts {
  created: number;
  updated: number;
  deleted: number;
  failed?: number;
  skipped?: number;
}

export function recordRunOutcome(
  recorder: DeploymentEventsStore | undefined,
  stackName: string,
  result: DeploymentRunResult,
  counts: RunCounts,
  durationMs?: number
): void {
  recorder?.record({
    eventType: 'RUN_FINISHED',
    stackName,
    result,
    ...(durationMs !== undefined && { durationMs }),
    counts,
  });
}

export function recordRunFailed(
  recorder: DeploymentEventsStore | undefined,
  stackName: string,
  error: unknown
): void {
  recorder?.record({
    eventType: 'RUN_FINISHED',
    stackName,
    result: 'FAILED',
    error: extractDeploymentEventError(error),
  });
}
