import {
  heldBeforeAfterFailure,
  isReplacedEvidencePath,
} from '../../../provisioning/cloud-control/elb-classic-held-before.js';
import { type DeployEngine } from '../../deploy-engine.js';
import { isAmbiguousOutcomeError } from '../../retryable-errors/transient.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';

export function unsettledObservedContext(
  unsettled: ReadonlySet<string>,
  currentResource: ResourceState
): { currentRecordObservedProperties?: Readonly<Record<string, unknown>> } {
  if (unsettled.size === 0 || currentResource.observedProperties === undefined) return {};
  return { currentRecordObservedProperties: currentResource.observedProperties };
}

export function recordObservedContext(
  unsettled: ReadonlySet<string>,
  currentResource: ResourceState
): {
  currentRecordObservedProperties?: Readonly<Record<string, unknown>>;
  observedBeforeUpdate?: Readonly<Record<string, unknown>>;
  readModelOmittedKeys?: readonly string[];
} {
  const base = unsettledObservedContext(unsettled, currentResource);
  if (
    currentResource.provisionedBy !== 'cc-api' ||
    currentResource.observedProperties === undefined
  )
    return base;
  return {
    ...base,
    observedBeforeUpdate: currentResource.observedProperties,
    ...(currentResource.ccReadModelOmittedKeys !== undefined && {
      readModelOmittedKeys: currentResource.ccReadModelOmittedKeys,
    }),
  };
}

export function unsettledMarkSinks(
  engine: DeployEngine,
  logicalId: string,
  resolvedProps: Record<string, unknown>,
  currentResource: ResourceState
): {
  markUnsettled: (propertyName: string) => void;
  markAttempted: (path: string, items: readonly string[]) => void;
} {
  return {
    // The sink lives on the engine so a mark outlives this call (deadline race, Ctrl-C, retry).
    markUnsettled: (propertyName: string) => {
      if (typeof propertyName !== 'string' || propertyName === '') return;
      // Record only top-level keys this update sends or the record holds; anything else would
      // pollute every later diff.
      if (
        !Object.hasOwn(resolvedProps, propertyName) &&
        !Object.hasOwn(currentResource.properties ?? {}, propertyName)
      ) {
        engine.logger.debug(
          safeMsg`${logicalId}: ignored an unsettled mark for ${propertyName}, which is not one of its properties`
        );
        return;
      }
      let marks = engine.unsettledMarks.get(logicalId);
      if (marks === undefined) {
        marks = new Set();
        engine.unsettledMarks.set(logicalId, marks);
      }
      marks.add(propertyName);
    },
    markAttempted: (path: string, items: readonly string[]) => {
      if (typeof path !== 'string' || path === '') return;
      let byPath = engine.unsettledItemMarks.get(logicalId);
      if (byPath === undefined) {
        byPath = new Map();
        engine.unsettledItemMarks.set(logicalId, byPath);
      }
      // Each pre-write read replaces the last; other marks accumulate across attempts.
      const names = isReplacedEvidencePath(path)
        ? new Set<string>()
        : (byPath.get(path) ?? new Set<string>());
      // Narrowed here, so the record and this deploy's rollback read the same evidence.
      const sent = heldBeforeAfterFailure(currentResource, new Map([[path, new Set(items)]]));
      for (const item of sent?.get(path) ?? [])
        if (typeof item === 'string' && item !== '') names.add(item);
      byPath.set(path, names);
    },
  };
}

/** The calls that reach a custom resource's handler; its others only carry the response. */
const HANDLER_CALLS: ReadonlySet<string> = new Set(['InvokeCommand', 'PublishCommand']);

/**
 * Notes that AWS accepted a write of this update, so a failure after it (a wait, a second call) is
 * reverted from what was sent. Cloud Control marks what its patch touched once the update failed,
 * a nested stack's writes belong to its own resources.
 */
export function acceptedWriteNoter(
  engine: Pick<DeployEngine, 'replacementRun' | 'unsettledMarks'>,
  update: {
    logicalId: string;
    resourceType: string;
    provider: ResourceProvider;
    provisionedBy: string | undefined;
  }
): {
  note: ((commandName: string, error?: unknown, unanswered?: true) => void) | undefined;
  noteRequest: ((accepted: Promise<boolean>) => void) | undefined;
  stop: () => void;
} {
  // The writes after a provider starts its own replacement go to the new copy.
  let replacing = false;
  const stop = (): void => {
    replacing = true;
  };
  if (update.resourceType === 'AWS::CloudFormation::Stack') {
    return { note: undefined, noteRequest: undefined, stop };
  }
  const { acceptedWrites, sentIfCutOff, unansweredRequests } = engine.replacementRun;
  if (update.provisionedBy === 'cc-api') {
    const noteAccepted = (): void => {
      if (!replacing) sentIfCutOff.add(update.logicalId);
    };
    const noteRequest = (accepted: Promise<boolean>): void => {
      const answered = accepted
        .then(
          (ok) => void (ok && noteAccepted()),
          () => undefined
        )
        .finally(() => {
          if (unansweredRequests.get(update.logicalId) === answered) {
            unansweredRequests.delete(update.logicalId);
          }
        });
      unansweredRequests.set(update.logicalId, answered);
    };
    return {
      note: (_commandName, error) => {
        if (error === undefined || isAmbiguousOutcomeError(error)) noteAccepted();
      },
      noteRequest,
      stop,
    };
  }
  const custom = isCustomResourceType(update.resourceType);
  let answer = (): void => undefined;
  if (!custom) {
    unansweredRequests.set(update.logicalId, new Promise((resolve) => (answer = resolve)));
  }
  return {
    note: (commandName, error, unanswered) => {
      if (custom && !HANDLER_CALLS.has(commandName)) return;
      if (unanswered) {
        if (!replacing) sentIfCutOff.add(update.logicalId);
        return;
      }
      answer();
      if (error !== undefined && !isAmbiguousOutcomeError(error)) {
        if (custom) sentIfCutOff.delete(update.logicalId);
        return;
      }
      if (
        update.provider.marksEveryWrite === true &&
        (engine.unsettledMarks.get(update.logicalId)?.size ?? 0) > 0
      )
        return;
      if (!replacing) acceptedWrites.add(update.logicalId);
    },
    noteRequest: undefined,
    stop,
  };
}
