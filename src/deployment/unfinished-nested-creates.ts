import type { CloudFormationTemplate } from '../types/resource.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import type { ResourceState, StackState } from '../types/state.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../types/state/superseded-journal-segments.js';
import { isUnfinishedCreateRow, unfinishedCreateRow } from '../state/nested-child-record.js';
import { recordHoldsNothing } from '../state/record-holds-nothing.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import type { DeployEngine } from './deploy-engine.js';
import { extractAllDependencies, extractTemplateAttributes } from './deploy-engine/record-shape.js';
import { journaledOrphanPolicy } from './deploy-engine/execute/helpers.js';
import { nestedChildStackName } from './nested-child-journal.js';
import { destroyChildCommand, detachingToOf } from './retained-nested-child.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

type Reader = Pick<S3StateBackend, 'getState' | 'loadRollbackJournal'>;

function rowFrom(
  physicalId: string,
  template: CloudFormationTemplate | undefined,
  logicalId: string,
  known?: ReadonlySet<string>
): ResourceState {
  const { deletionPolicy, updateReplacePolicy } = extractTemplateAttributes(template, logicalId);
  return unfinishedCreateRow({
    physicalId,
    dependencies: extractAllDependencies(template, logicalId)?.filter(
      (id) => known?.has(id) ?? true
    ),
    deletionPolicy: journaledOrphanPolicy(deletionPolicy),
    updateReplacePolicy: journaledOrphanPolicy(updateReplacePolicy),
  });
}

/**
 * Records the row as unfinished once the nested create may start, so a kill, a failure or a force
 * quit leaves a parent record that names the child.
 */
export function nestedCreateStarted(
  engine: DeployEngine,
  resources: Record<string, ResourceState>,
  template: CloudFormationTemplate | undefined,
  resourceType: string,
  logicalId: string
): { onNestedCreateStarted?: (physicalId: string) => Promise<void> } {
  const save = engine.saveRecordSoon;
  if (resourceType !== NESTED_STACK_TYPE || save === undefined) return {};
  return {
    onNestedCreateStarted: (physicalId) => {
      resources[logicalId] = rowFrom(physicalId, template, logicalId);
      return save(logicalId);
    },
  };
}

/** After a failed nested create: the row stays only while the child still tracks something. */
export async function dropRowOfEmptyChild(
  engine: DeployEngine,
  resources: Record<string, ResourceState>,
  stackName: string,
  logicalId: string
): Promise<void> {
  if (!isUnfinishedCreateRow(resources[logicalId])) return;
  const child = nestedChildStackName(stackName, logicalId);
  if (await childTracksNothing(engine.stateBackend, child, engine.stackRegion)) {
    delete resources[logicalId];
  }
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

export interface AdoptUnfinishedArgs {
  state: StackState;
  stackName: string;
  region: string;
  /** The stack's own rollback journal; none when it has none or cannot be read. */
  segments: readonly RollbackJournalSegment[] | null | undefined;
  template: CloudFormationTemplate | undefined;
  backend: Reader;
  accountId: () => Promise<string | undefined>;
  /** Told of a child no command will address: nothing else would name it. */
  warn: (message: string) => void;
}

/**
 * A cdkd before #9540 recorded an unfinished nested create only in the parent's journal. Adds its
 * row to `state`, so every command treats it like the row a deploy records now. Fails closed: a
 * child the journaled run did not write, or whose DeletionPolicy is unknown, is left alone.
 */
export async function adoptUnfinishedNestedCreates(args: AdoptUnfinishedArgs): Promise<string[]> {
  const { state, stackName, region, template, backend, warn } = args;
  const adopted: string[] = [];
  for (const [logicalId, runs] of runsOfFailedCreates(state, args.segments)) {
    if (Object.hasOwn(state.resources, logicalId)) continue;
    const child = nestedChildStackName(stackName, logicalId);
    const verdict = await childOfRuns(backend, child, stackName, region, runs);
    if (verdict === 'nothing') continue;
    const declared = template?.Resources?.[logicalId]?.Type === NESTED_STACK_TYPE;
    const accountId = verdict === 'proven' && declared ? await args.accountId() : undefined;
    if (accountId === undefined) {
      // A declared row goes on to its create, which judges the child itself.
      if (!declared) warn(leftoverChildWarning(child, region));
      continue;
    }
    const known = new Set(Object.keys(state.resources));
    const arn = `arn:cdkd-local:${region}:${accountId}:nested-stack/${stackName}/${logicalId}`;
    state.resources = { ...state.resources, [logicalId]: rowFrom(arn, template, logicalId, known) };
    adopted.push(logicalId);
  }
  return adopted;
}

/** Per nested row, the runs whose failed CREATE of it no later operation superseded. */
function runsOfFailedCreates(
  state: Pick<StackState, 'supersededJournalSegments'>,
  segments: unknown
): Map<string, Set<string | undefined>> {
  const runs = new Map<string, Set<string | undefined>>();
  if (!Array.isArray(segments)) return runs;
  const stamp = supersededJournalSegmentsOf(state);
  for (const segment of segments as RollbackJournalSegment[]) {
    if (isSegmentSupersededBySuccess(stamp, segment)) continue;
    for (const op of segment.operations ?? []) runs.delete(op.logicalId);
    for (const op of segment.failedOperations ?? []) {
      if (op.resourceType !== NESTED_STACK_TYPE || op.changeType !== 'CREATE') continue;
      runs.set(op.logicalId, (runs.get(op.logicalId) ?? new Set()).add(segment.runId));
    }
    for (const id of segment.supersededLogicalIds ?? []) runs.delete(id);
  }
  return runs;
}

/**
 * `proven`: the child's own journal holds a segment of one of the runs, so that run deployed it. A
 * failed CREATE alone proves nothing: it is journaled too when the create stopped before the child,
 * over resources a Retain policy kept there.
 */
async function childOfRuns(
  backend: Reader,
  child: string,
  parent: string,
  region: string,
  runs: ReadonlySet<string | undefined>
): Promise<'nothing' | 'unproven' | 'proven'> {
  try {
    const state = (await backend.getState(child, region, { readOnly: true }))?.state;
    if (state === undefined) return 'nothing';
    if (state.parentStack !== parent || state.parentRegion !== region) return 'nothing';
    const journal = await backend.loadRollbackJournal(child, region);
    const segments = journal?.segments ?? [];
    if (recordHoldsNothing(state) && (await childTracksNothing(backend, child, region))) {
      // Its own nested creates may still hold resources, which its record does not show.
      const below = [...runsOfFailedCreates(state, segments)];
      const verdicts = await Promise.all(
        below.map(([id, its]) =>
          childOfRuns(backend, nestedChildStackName(child, id), child, region, its)
        )
      );
      if (verdicts.every((v) => v === 'nothing')) return 'nothing';
    }
    if (detachingToOf(state) !== undefined) return 'unproven';
    return segments.some((s) => s.runId !== undefined && runs.has(s.runId)) ? 'proven' : 'unproven';
  } catch {
    return 'unproven';
  }
}

export function leftoverChildWarning(child: string, region: string): string {
  return (
    safeMsg`Kept nested stack ${displayStackName(child)}: its create never finished, and cdkd cannot ` +
    `prove that it may delete it (no DeletionPolicy, or no run of that create, is known). ` +
    `To delete its resources, run: ${destroyChildCommand(child, region)}`
  );
}
