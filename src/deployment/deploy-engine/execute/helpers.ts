import { type DeployEngine } from '../../deploy-engine.js';
import { CLASSIC_ELB_EVIDENCE_PATHS } from '../../../provisioning/cloud-control/elb-classic-held-before.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { type ResourceState } from '../../../types/state.js';
import { extractAllDependencies, extractTemplateAttributes } from '../record-shape.js';
import { dropFailedUpdateMacs } from '../noecho-macs.js';
import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';
import type { FailedOperation } from '../../rollback-executor.js';
import { CreatedResourceSink } from '../../../provisioning/created-resource-sink.js';
import { ResourceTimeoutError } from '../../../utils/error-handler.js';
import { hasReplayMayCollide, isAmbiguousOutcomeError } from '../../retryable-errors.js';
import {
  orphanNeedsIdentity,
  readResourceIdentity,
} from '../../rollback-executor/orphan-identity.js';
import {
  unsettledItemsTopKey,
  withUnsettledItems,
  withoutItemPath,
  withUnsettledProperties,
} from '../../../state/unsettled-properties.js';

/**
 * An unrecognized DeletionPolicy becomes Retain: the policy decides whether --revert-failed
 * deletes the resource.
 */
export function journaledOrphanPolicy(
  policy: unknown
): 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined {
  if (policy === undefined) return undefined;
  return policy === 'Delete' ||
    policy === 'Retain' ||
    policy === 'Snapshot' ||
    policy === 'RetainExceptOnCreate'
    ? policy
    : 'Retain';
}

export function recordUnsettledMarks(
  engine: DeployEngine,
  newResources: Record<string, ResourceState>,
  only?: string
): void {
  dropFailedUpdateMacs(engine, newResources, only);
  for (const [logicalId, marks] of engine.unsettledMarks) {
    if (only !== undefined && logicalId !== only) continue;
    if (marks.size === 0 || !Object.hasOwn(newResources, logicalId)) continue;
    newResources[logicalId] = withRunMarks(engine, logicalId, newResources[logicalId]!);
  }
}

/**
 * What this run's update of a resource marked, apart from its record. An evidence path the run read
 * again is there even when empty: it replaces what the record holds.
 */
export function cutOffMarksOf(
  engine: Pick<DeployEngine, 'unsettledMarks' | 'unsettledItemMarks'>,
  logicalId: string,
  record: ResourceState
): FailedOperation['cutOffMarks'] {
  const { unsettledProperties: _names, unsettledItems: _items, ...bare } = record;
  const marked = withRunMarks(engine, logicalId, bare);
  if (marked.unsettledProperties === undefined) return undefined;
  const items = engine.unsettledItemMarks.get(logicalId);
  const reread = CLASSIC_ELB_EVIDENCE_PATHS.filter((path) => items?.has(path) === true);
  const unsettledItems = {
    ...Object.fromEntries(reread.map((path) => [path, []])),
    ...marked.unsettledItems,
  };
  return {
    unsettledProperties: marked.unsettledProperties,
    ...(Object.keys(unsettledItems).length > 0 && { unsettledItems }),
  };
}

/** The record with what this run's update of it marked. */
export function withRunMarks(
  engine: Pick<DeployEngine, 'unsettledMarks' | 'unsettledItemMarks'>,
  logicalId: string,
  record: ResourceState
): ResourceState {
  const marks = engine.unsettledMarks.get(logicalId);
  if (marks === undefined || marks.size === 0) return record;
  let marked = withUnsettledProperties(record, marks);
  const items = engine.unsettledItemMarks.get(logicalId);
  // The latest pre-write read replaces an earlier one: a policy the template took over since is cdkd's.
  for (const path of CLASSIC_ELB_EVIDENCE_PATHS) {
    if (items?.has(path) === true) marked = withoutItemPath(marked, path);
  }
  return items === undefined || items.size === 0 ? marked : withUnsettledItems(marked, items);
}

export function dropUnsettledMarks(
  engine: DeployEngine,
  logicalId: string,
  names: ReadonlySet<string>
): void {
  const marks = engine.unsettledMarks.get(logicalId);
  if (marks !== undefined) for (const name of names) marks.delete(name);
  const items = engine.unsettledItemMarks.get(logicalId);
  if (items !== undefined) {
    for (const path of [...items.keys()]) {
      if (names.has(unsettledItemsTopKey(path))) items.delete(path);
    }
  }
}

/**
 * Whether a failed delete-first create left its own copy under the old id: a rollback must not take
 * the identity it leaves in the record for its re-create's. `undefined` where it may have made one
 * unmarked.
 */
export function forwardCopyLeft(
  error: unknown,
  logicalId: string,
  resourceType: string,
  markedCreatedId: string | undefined,
  oldPhysicalId: string
): boolean | undefined {
  if (samePhysicalId(resourceType, markedCreatedId, oldPhysicalId)) return true;
  if (
    deadlineFiredFor(error, logicalId) ||
    hasReplayMayCollide(error) ||
    isAmbiguousOutcomeError(error)
  ) {
    return undefined;
  }
  return false;
}

/** Cloud Control answers a request within a second or two; the operation itself runs on. */
export const REQUEST_ANSWER_WAIT_MS = 5_000;

export async function settledWithin(work: Promise<void> | undefined, ms: number): Promise<void> {
  if (work === undefined) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

export function deadlineFiredFor(error: unknown, logicalId: string): boolean {
  try {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
      if (current instanceof ResourceTimeoutError) return current.logicalId === logicalId;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Unreadable chain: not a deadline.
  }
  return false;
}

export const NO_REPLACEMENT_ORPHAN_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::Stack',
  'AWS::SQS::QueuePolicy',
  'AWS::SNS::TopicPolicy',
]);

export interface ReportedCreateToSettle {
  readonly sink: Pick<CreatedResourceSink, 'report'>;
  readonly failedOp: FailedOperation;
  readonly replaced?: ResourceState;
  readonly refused: boolean;
  readonly provisionedBy?: 'sdk' | 'cc-api' | undefined;
}

export async function settleReportedCreates(
  engine: DeployEngine,
  template: CloudFormationTemplate,
  failedOperations: FailedOperation[],
  pending: readonly ReportedCreateToSettle[],
  readIdentity = true
): Promise<void> {
  for (const { sink, failedOp, replaced, refused, provisionedBy = 'sdk' } of pending) {
    const report = sink.report;
    if (report === undefined) continue;
    let orphanOp: FailedOperation;
    if (replaced === undefined) {
      delete failedOp.nameTakenAtCreate;
      delete failedOp.nameHeldBy;
      failedOp.provisionedBy = provisionedBy;
      failedOp.physicalId = report.physicalId;
      failedOp.physicalIdRecoveredFromError = true;
      failedOp.deletionPolicy = journaledOrphanPolicy(
        extractTemplateAttributes(template, failedOp.logicalId).deletionPolicy
      );
      orphanOp = failedOp;
    } else {
      if (samePhysicalId(failedOp.resourceType, report.physicalId, replaced.physicalId)) {
        if (engine.replacementRun.oldDeletedBeforeCreate.has(failedOp.logicalId)) {
          failedOp.forwardCopyLeft = true;
        }
        continue;
      }
      failedOp.replacementOrphaned = engine.replacementRun.oldDeletedBeforeCreate.has(
        failedOp.logicalId
      )
        ? 'delete-first'
        : 'create-first';
      orphanOp = replacementOrphanOpFor(
        engine,
        template,
        failedOp.logicalId,
        failedOp.resourceType,
        replaced,
        report.physicalId,
        refused,
        provisionedBy
      );
      failedOperations.push(orphanOp);
    }
    await journalOrphanIdentity(engine, orphanOp, report.createdResourceIdentity, readIdentity);
  }
}

/** What a journaled op's copy may read: a re-run's registry holds by it (left-live-seed.ts). */
export function journaledReads(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): { reads?: string[] } {
  const reads = extractAllDependencies(template, logicalId);
  return reads === undefined && template?.Resources?.[logicalId] === undefined
    ? {}
    : { reads: reads ?? [] };
}

export function replacementOrphanOpFor(
  engine: DeployEngine,
  template: CloudFormationTemplate,
  logicalId: string,
  resourceType: string,
  record: ResourceState,
  createdId: string,
  refused: boolean,
  provisionedBy: 'sdk' | 'cc-api' = 'sdk'
): FailedOperation {
  return {
    logicalId,
    changeType: 'CREATE',
    resourceType,
    provisionedBy,
    physicalId: createdId,
    ...journaledReads(template, logicalId),
    physicalIdRecoveredFromError: true,
    deletionPolicy: journaledOrphanPolicy(
      extractTemplateAttributes(template, logicalId).deletionPolicy
    ),
    replacedPhysicalId: record.physicalId,
    replacedResourceType: record.resourceType,
    ...(engine.replacementRun.oldDeletedBeforeCreate.has(logicalId) && {
      replacedResourceDeleted: true,
    }),
    ...(!refused && {
      attemptedProperties: engine.attemptedResolvedProps.get(logicalId),
    }),
    ...engine.replacementRun.sentCustomRequests.get(logicalId),
  };
}

export async function journalOrphanIdentity(
  engine: DeployEngine,
  orphanOp: FailedOperation,
  carried: string | undefined,
  readIdentity = true
): Promise<void> {
  if (
    orphanOp.physicalId === undefined ||
    orphanOp.deletionPolicy === 'Retain' ||
    !orphanNeedsIdentity(orphanOp)
  ) {
    return;
  }
  if (carried !== undefined) {
    orphanOp.createdResourceIdentity = carried;
  } else if (readIdentity && engine.interruptCause !== 'user') {
    const identity = await readResourceIdentity(
      engine.providerRegistry,
      {
        resourceType: orphanOp.resourceType,
        physicalId: orphanOp.physicalId,
        provisionedBy: orphanOp.provisionedBy,
      },
      engine.stackRegion
    );
    if (typeof identity === 'string') orphanOp.createdResourceIdentity = identity;
  }
}
