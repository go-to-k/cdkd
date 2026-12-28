import type { CloudFormationTemplate, CreateContext } from '../types/resource.js';
import type { RollbackJournal, RollbackJournalSegment } from '../types/rollback-journal.js';
import type { ResourceState, StackState } from '../types/state.js';
import { isUnfinishedCreateRow, unfinishedCreateRow } from '../state/nested-child-record.js';
import { recordHoldsNothing } from '../state/record-holds-nothing.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import type { FailedOperation } from './rollback-executor.js';
import { extractAllDependencies, extractTemplateAttributes } from './deploy-engine/record-shape.js';
import { journaledOrphanPolicy } from './deploy-engine/execute/helpers.js';
import { nestedChildStackName } from './nested-child-journal.js';
import { journalOwnsNestedChild } from './prior-attempt-scope.js';
import { destroyChildSentence } from './retained-nested-child.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const MAX_DEPTH = 32;

type Reader = Pick<S3StateBackend, 'getState' | 'loadRollbackJournal'>;

function rowFrom(
  physicalId: string,
  template: CloudFormationTemplate | undefined,
  logicalId: string
): ResourceState {
  const { deletionPolicy, updateReplacePolicy } = extractTemplateAttributes(template, logicalId);
  return unfinishedCreateRow({
    physicalId,
    dependencies: extractAllDependencies(template, logicalId),
    deletionPolicy: journaledOrphanPolicy(deletionPolicy),
    updateReplacePolicy: journaledOrphanPolicy(updateReplacePolicy),
  });
}

/**
 * Records the row as unfinished once the nested create may start, so a kill, a failure or a force
 * quit leaves a parent record that names the child.
 */
export function nestedCreateStarted(
  save: ((logicalId: string) => Promise<void>) | undefined,
  resources: Record<string, ResourceState>,
  template: CloudFormationTemplate | undefined,
  resourceType: string,
  logicalId: string
): Pick<CreateContext, 'onNestedCreateStarted' | 'onNestedCreateEnded'> {
  if (resourceType !== NESTED_STACK_TYPE || save === undefined) return {};
  let row: ResourceState | undefined;
  return {
    onNestedCreateStarted: (physicalId) => {
      row = rowFrom(physicalId, template, logicalId);
      resources[logicalId] = row;
      return save(logicalId);
    },
    onNestedCreateEnded: (heldNothing) => {
      if (row !== undefined) endedChildDeploys.set(row, { heldNothing });
    },
  };
}

/** Rows whose child deploy has returned: a timed-out create leaves its child still running. */
const endedChildDeploys = new WeakMap<ResourceState, { heldNothing: boolean }>();

const createdChildOps = new WeakSet<FailedOperation>();

/**
 * The child was deployed in full and a later step of the row's create failed. A child that already
 * held resources is not this deploy's to delete.
 */
export function noteCreatedChild(op: FailedOperation, row: ResourceState | undefined): void {
  if (row !== undefined && isUnfinishedCreateRow(row) && endedChildDeploys.get(row)?.heldNothing) {
    createdChildOps.add(op);
  }
}

/**
 * A nested create that left no row made nothing. Journaled with no id, it would read as one of a
 * cdkd before #9540, which gives the next create whatever the child holds.
 */
export function leftNoNestedRow(op: FailedOperation): boolean {
  return op.resourceType === NESTED_STACK_TYPE && op.changeType === 'CREATE' && !op.physicalId;
}

/** Only the deploy that failed sees `true`: its rollback deletes the child, as any it created. */
export function createdItsChild(op: FailedOperation): boolean {
  return createdChildOps.has(op);
}

/** After a failed nested create: the row stays only while the child still tracks something. */
export async function dropRowOfEmptyChild(
  backend: Reader,
  region: string,
  resources: Record<string, ResourceState>,
  stackName: string,
  logicalId: string
): Promise<void> {
  const row = resources[logicalId];
  if (row === undefined || !isUnfinishedCreateRow(row) || !endedChildDeploys.has(row)) return;
  const child = nestedChildStackName(stackName, logicalId);
  if (await childTracksNothing(backend, child, region)) {
    delete resources[logicalId];
  }
}

/**
 * Before a command drops the rows of `ids`: a failed CREATE an earlier cdkd journaled for one would
 * still give its child to the next create. It throws, so that the caller then keeps the rows.
 */
export async function disownNestedCreates(
  backend: Pick<S3StateBackend, 'markRollbackJournalSuperseded'>,
  stackName: string,
  region: string,
  { resources }: Pick<StackState, 'resources'>,
  ids: readonly string[]
): Promise<void> {
  const nested = ids.filter((id) => resources[id]?.resourceType === NESTED_STACK_TYPE);
  if (nested.length > 0) await backend.markRollbackJournalSuperseded(stackName, region, nested);
}

async function childTracksNothing(
  backend: Reader,
  child: string,
  region: string
): Promise<boolean> {
  try {
    const state = (await backend.getState(child, region, { readOnly: true }))?.state;
    if (state === undefined) return true;
    if (!recordHoldsNothing(state)) return false;
    const journal = await backend.loadRollbackJournal(child, region);
    return !(journal?.segments ?? []).some((segment) =>
      (segment.failedOperations ?? []).some(
        (op) =>
          op.changeType === 'CREATE' &&
          (Boolean(op.physicalId) || op.pendingCloudControlRequest !== undefined)
      )
    );
  } catch {
    return false;
  }
}

/**
 * A create that failed under a cdkd before #9540 left its child with no row. Only a row proves that
 * cdkd may delete a child, so this names each one that `declared` does not list, and changes
 * nothing. Reads a child only when the parent's journal holds a failed create of it.
 */
export async function nameLeftoverChildren(args: {
  state: Pick<StackState, 'resources'>;
  stackName: string;
  region: string;
  /** The stack's own rollback journal; none when it has none or cannot be read. */
  segments: unknown;
  declared: Pick<CloudFormationTemplate, 'Resources'>;
  backend: Reader;
  warn: (message: string) => void;
}): Promise<void> {
  const { stackName, region, declared, backend } = args;
  const ids = failedCreatesWithoutRow(args.state, args.segments).filter(
    (id) => declared.Resources?.[id]?.Type !== NESTED_STACK_TYPE
  );
  const found = await Promise.all(ids.map((id) => leftoversAt(backend, stackName, id, region, 0)));
  for (const child of found.flat()) args.warn(leftoverChildWarning(child, region));
}

/** The nested rows a deploy failed to create, and which have no record now. */
function failedCreatesWithoutRow(
  { resources }: Pick<StackState, 'resources'>,
  segments: unknown
): string[] {
  const ids = (Array.isArray(segments) ? (segments as RollbackJournalSegment[]) : [])
    .flatMap((segment) => segment.failedOperations ?? [])
    .filter((op) => op.resourceType === NESTED_STACK_TYPE && op.changeType === 'CREATE')
    .map((op) => op.logicalId);
  return [...new Set(ids)].filter((id) => !Object.hasOwn(resources ?? {}, id));
}

/** The nested stacks below `stackName` that its journal gives to a create of their row. */
export async function leftoversTakenBy(
  backend: Reader,
  stackName: string,
  region: string,
  journal: RollbackJournal
): Promise<string[]> {
  const ids = failedCreatesWithoutRow({ resources: {} }, journal.segments).filter((id) =>
    journalOwnsNestedChild(journal, id)
  );
  const found = await Promise.all(ids.map((id) => leftoversAt(backend, stackName, id, region, 0)));
  return found.flat();
}

async function leftoversAt(
  backend: Reader,
  parent: string,
  logicalId: string,
  region: string,
  depth: number
): Promise<string[]> {
  const child = nestedChildStackName(parent, logicalId);
  try {
    const state = (await backend.getState(child, region, { readOnly: true }))?.state;
    if (state === undefined) return [];
    if (state.parentStack !== parent || state.parentRegion !== region) return [];
    if (!recordHoldsNothing(state) || depth >= MAX_DEPTH) return [child];
    if (!(await childTracksNothing(backend, child, region))) return [child];
    const segments = (await backend.loadRollbackJournal(child, region))?.segments;
    const below = failedCreatesWithoutRow(state, segments);
    const found = await Promise.all(
      below.map((id) => leftoversAt(backend, child, id, region, depth + 1))
    );
    return found.flat();
  } catch {
    return [child];
  }
}

function leftoverChildWarning(child: string, region: string): string {
  return (
    safeMsg`Kept nested stack ${displayStackName(child)}: a deploy failed while it created it, and ` +
    `its parent's state has no row for it, so no command on the parent deletes it. ` +
    destroyChildSentence(child, region)
  );
}
