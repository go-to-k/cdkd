import {
  type FailureToDiagnose,
  diagnosisTargetOf,
  readDiagnosisTarget,
} from '../../../deployment/diagnosis/target.js';
import { type StackPrincipal, stackPrincipal } from '../../../deployment/diagnosis/cloudtrail.js';
import { maskLogText } from '../../../deployment/diagnosis/log-text.js';
import { injectiveKey } from '../../../state/record-keys.js';
import type { DeploymentEventsReader } from '../../../state/deployment-events-store.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { DeploymentEvent } from '../../../types/deployment-events.js';
import type { ResourceState } from '../../../types/state.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { isInterruptedWaitMessage } from '../../../provisioning/interrupt-watch.js';
import { getLogger } from '../../../utils/logger.js';

const FAILURE_EVENTS = new Set<string>(['RESOURCE_FAILED', 'ROLLBACK_RESOURCE_FAILED']);

export interface RecordedFailure {
  stackName: string;
  logicalId: string;
  resourceType: string;
  error: string;
  failedAt: number;
  toDiagnose?: FailureToDiagnose;
}

export interface RunToDiagnose {
  runId: string;
  command?: string;
  failed: boolean;
  events: DeploymentEvent[];
}

/**
 * The newest failed run. Rollback runs are skipped, because the deploy they undo is what failed,
 * and so is an unfinished run that recorded no failure; a later success ends the search.
 */
export async function selectRunToDiagnose(
  reader: Pick<DeploymentEventsReader, 'listRuns' | 'readRunEvents'>,
  stackName: string,
  region: string,
  runId: string | undefined
): Promise<RunToDiagnose | undefined> {
  if (runId !== undefined) {
    const events = await reader.readRunEvents(stackName, region, runId);
    if (events === null) {
      throw new CdkdError(
        `No deployment-event stream found for run ${displayIdent(runId)} ` +
          `of stack ${displayStackName(stackName)} in region ${displayIdent(region)}.`,
        'EVENTS_RUN_NOT_FOUND'
      );
    }
    const command = events.find((e) => e.eventType === 'RUN_STARTED')?.command;
    const result = events.findLast((e) => e.eventType === 'RUN_FINISHED')?.result;
    return {
      runId,
      ...(command !== undefined && { command }),
      // A run with neither an end nor a failure may still be running.
      failed:
        result === undefined
          ? events.some((e) => FAILURE_EVENTS.has(e.eventType))
          : result !== 'SUCCEEDED',
      events,
    };
  }
  for (const run of await reader.listRuns(stackName, region)) {
    if (run.command === 'rollback') continue;
    if (run.result === 'SUCCEEDED') return undefined;
    const events = (await reader.readRunEvents(stackName, region, run.runId)) ?? [];
    if (run.result !== 'FAILED' && !events.some((e) => FAILURE_EVENTS.has(e.eventType))) continue;
    return { runId: run.runId, command: run.command, failed: true, events };
  }
  return undefined;
}

export function createDiagnosisSourceReader(
  backend: Pick<S3StateBackend, 'getState'>,
  region: string
): {
  failuresOf(stackName: string, events: readonly DeploymentEvent[]): Promise<RecordedFailure[]>;
  principalsOf(stackName: string, events: readonly DeploymentEvent[]): Promise<StackPrincipal[]>;
} {
  const read = new Map<string, Promise<Record<string, ResourceState>>>();
  /** State only adds detail, so an unreadable or absent record is not an error here. */
  const resourcesOf = (stackName: string): Promise<Record<string, ResourceState>> => {
    let resources = read.get(stackName);
    if (resources === undefined) {
      resources = backend.getState(stackName, region).then(
        (found) => found?.state.resources ?? {},
        (error: unknown) => {
          getLogger().debug(
            safeMsg`State not read: ${error instanceof Error ? error.name : 'Error'}`
          );
          return {};
        }
      );
      read.set(stackName, resources);
    }
    return resources;
  };

  const principalsOf = async (
    stackName: string,
    events: readonly DeploymentEvent[]
  ): Promise<StackPrincipal[]> => {
    const byKey = new Map<string, StackPrincipal>();
    const add = (principal: StackPrincipal | undefined): void => {
      if (principal !== undefined) {
        byKey.set(injectiveKey(principal.resourceType, principal.name), principal);
      }
    };
    const stacks = new Set([stackName, ...events.map((e) => e.stackName ?? stackName)]);
    for (const stack of stacks) {
      for (const [id, record] of Object.entries(await resourcesOf(stack))) {
        add(stackPrincipal(id, record?.resourceType, record?.physicalId));
      }
    }
    // A rollback deletes the roles the run created, and only the events still name them.
    for (const event of events) {
      if (event.eventType === 'RESOURCE_SUCCEEDED') {
        add(stackPrincipal(event.logicalId, event.resourceType, event.physicalId));
      }
    }
    return [...byKey.values()];
  };

  return {
    async failuresOf(stackName, events) {
      const failures: RecordedFailure[] = [];
      const started = new Map<string, number>();
      let functions: string[] | undefined;
      for (const event of events) {
        const owner = event.stackName ?? stackName;
        const key = injectiveKey(owner, event.logicalId ?? '');
        const at = Date.parse(event.timestamp) || 0;
        if (event.eventType === 'RESOURCE_STARTED') started.set(key, at);
        if (!FAILURE_EVENTS.has(event.eventType) || event.logicalId === undefined) continue;
        // A wait cut short by another failure has no cause of its own.
        const investigable =
          event.eventType === 'RESOURCE_FAILED' &&
          !isInterruptedWaitMessage(event.error?.message ?? '');
        const resourceType = event.resourceType ?? '';
        const target = investigable
          ? (readDiagnosisTarget(resourceType, event.diagnosisTarget) ??
            (await targetFromState(resourcesOf, owner, event.logicalId, resourceType)))
          : undefined;
        if (target?.kind === 'custom-resource' && event.error?.message?.includes('/aws/lambda/')) {
          functions ??= (await principalsOf(stackName, events))
            .filter((p) => p.resourceType === 'AWS::Lambda::Function')
            .map((p) => p.name);
        }
        failures.push({
          stackName: owner,
          logicalId: event.logicalId,
          resourceType,
          // A handler's reason can hold the pre-signed response URL.
          error: maskLogText(
            event.error?.message || event.error?.name || 'No error was recorded.',
            (text) => text
          ),
          failedAt: at,
          ...(target !== undefined &&
            at > 0 && {
              toDiagnose: {
                logicalId: event.logicalId,
                resourceType,
                target,
                startedAt: started.get(key) ?? at - 5 * 60_000,
                failedAt: at,
                ...(event.error?.message !== undefined && { message: event.error.message }),
                ...(functions !== undefined && { stackFunctions: functions }),
              },
            }),
        });
      }
      return failures;
    },
    principalsOf,
  };
}

async function targetFromState(
  resourcesOf: (stackName: string) => Promise<Record<string, ResourceState>>,
  stackName: string,
  logicalId: string,
  resourceType: string
): Promise<ReturnType<typeof diagnosisTargetOf>> {
  // An uninvestigated type costs no state read.
  const investigated =
    resourceType === 'AWS::ECS::Service' ||
    resourceType === 'AWS::CloudFormation::CustomResource' ||
    resourceType.startsWith('Custom::');
  if (!investigated) return undefined;
  const record = (await resourcesOf(stackName))[logicalId];
  return record === undefined || record.resourceType !== resourceType
    ? undefined
    : diagnosisTargetOf(resourceType, record.properties, record.physicalId);
}
