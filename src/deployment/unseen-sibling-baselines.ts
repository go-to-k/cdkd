import {
  type CrossStackWriters,
  loadCrossStackWriters,
} from '../cli/commands/drift/cross-stack-writers.js';
import { hasUnexplainedMember } from '../provisioning/sibling-owned-members/unexplained-members.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { Logger } from '../types/config.js';
import type { ResourceState, StackState } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { buildReadCurrentStateContext } from './read-current-state-context.js';
import { resourcesWithoutRedactedSiblingMembers } from './sibling-redacted-baselines.js';

type Records = Record<string, ResourceState>;
type State = Pick<StackState, 'resources' | 'orphans' | 'supersededResources'>;

/** The records whose baseline holds a member nothing known explains. */
function recordsWithUnexplainedMembers(
  state: State,
  logicalIds: Iterable<string>,
  otherStacks?: CrossStackWriters['siblings']
): string[] {
  return [...logicalIds].filter((logicalId) => {
    const record = state.resources[logicalId];
    if (record?.observedProperties === undefined) return false;
    return hasUnexplainedMember(
      record.resourceType,
      record.physicalId,
      record.observedProperties,
      record.properties,
      buildReadCurrentStateContext(state, logicalId, otherStacks).siblings ?? {}
    );
  });
}

/** Marks the records as holding no baseline yet. */
function withholdBaselines(resources: Records, logicalIds: readonly string[]): void {
  for (const logicalId of logicalIds) {
    const record = resources[logicalId]!;
    const {
      observedProperties: _baseline,
      observedMaskedLeaves: _leaves,
      ccReadModelOmittedKeys: _omitted,
      ccUnsetKeysAtCapture: _unset,
      lateReadPathsUnsetAtCapture: _late,
      observedCaptureMissed: _marker,
      ...rest
    } = record;
    resources[logicalId] = { ...rest, observedCaptureMissed: true };
  }
}

export function baselinesOf(resources: Readonly<Records>): Map<string, unknown> {
  return new Map(Object.entries(resources).map(([id, r]) => [id, r?.observedProperties]));
}

/**
 * Reads the region's other stacks only when a baseline captured since `before` holds a member
 * nothing in this stack explains, as it may be the secret of a record there.
 */
export async function settleUnseenSiblings(args: {
  stateBackend: Pick<S3StateBackend, 'getState' | 'listStacks'>;
  logger: Pick<Logger, 'warn'>;
  stackName: string;
  region: string;
  state: State;
  before: ReadonlyMap<string, unknown>;
}): Promise<void> {
  const { stateBackend, logger, stackName, region, state, before } = args;
  const { resources } = state;
  const captured = Object.keys(resources).filter(
    (id) => resources[id]?.observedProperties !== before.get(id)
  );
  const unexplained = recordsWithUnexplainedMembers(state, captured);
  if (unexplained.length === 0) return;
  let writers: CrossStackWriters = { siblings: {}, unreadableWriterStacks: [] };
  let failure: string | undefined;
  try {
    writers = await loadCrossStackWriters(stateBackend, stackName, region, state);
  } catch (err) {
    failure = describeAwsFailure(err).summary;
  }
  Object.assign(resources, resourcesWithoutRedactedSiblingMembers(resources, writers.siblings));
  if (failure === undefined && writers.unreadableWriterStacks.length === 0) return;
  const open = recordsWithUnexplainedMembers(state, unexplained, writers.siblings);
  if (open.length === 0) return;
  withholdBaselines(resources, open);
  logger.warn(
    safeMsg`${open.join(', ')}: AWS holds a member this stack does not record, and the state of the region's other stacks could not be read (${failure ?? writers.unreadableWriterStacks.join(', ')}), so no drift baseline was stored: the member may be a secret of another stack. 'cdkd drift' reports it as not fully compared until a later deploy captures one.`
  );
}
