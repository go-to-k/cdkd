import {
  getAttRefsForPromotion,
  readsMovingAttribute,
} from '../analyzer/diff-calculator/in-place-promotion.js';
import {
  CHILD_RECORD_CHANGED_KEY,
  isMarkedChildRow,
  withoutChildRecordMark,
} from '../state/nested-child-record.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState, StackState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { findMaskedCrossStackReads } from './create-only-credential-reads.js';
import type { DeployEngine } from './deploy-engine.js';
import { nestedChildStackName } from './nested-child-journal.js';
import type { ResolverContext } from './intrinsic-function-resolver.js';
import { lacksMaskedValue, type MaskedReadScope } from './masked-read-runs.js';
import {
  unfinishedChildNote,
  unfinishedNestedChildrenInBackend,
  type JournalReader,
} from './unfinished-nested-children.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const MAX_DEPTH = 32;

type StateReader = (stackName: string) => Promise<Pick<StackState, 'resources'> | undefined>;

/**
 * Whether an unfinished nested stack runs only to send again what a rollback could not put back.
 * Any other unfinished work must keep refusing the deploy, so an unreadable record answers no.
 */
async function runsOnlyForReverted(args: {
  logicalId: string;
  state: StackState;
  template: CloudFormationTemplate;
  stackName: string;
  region: string;
  stateOf: StateReader;
  loadJournal: JournalReader;
}): Promise<boolean> {
  const { logicalId, state, template, stackName, region, stateOf, loadJournal } = args;
  const row = state.resources[logicalId];
  if (row === undefined || !isUnsettledRow(row)) return false;
  const properties = withoutChildRecordMark(row.resourceType, row.properties);
  const unmarked = { ...state, resources: { [logicalId]: { ...row, properties } } };
  try {
    const scope = { state: unmarked, template, stackName, region, loadJournal };
    if ((await unfinishedNestedChildrenInBackend(scope)).size > 0) return false;
    return await holdsOnlyReverted(nestedChildStackName(stackName, logicalId), stateOf);
  } catch {
    return false;
  }
}

const isUnsettledRow = (row: ResourceState | undefined): boolean =>
  row?.resourceType === NESTED_STACK_TYPE &&
  row.properties[CHILD_RECORD_CHANGED_KEY] === 'unsettled';

async function holdsOnlyReverted(
  stackName: string,
  stateOf: StateReader,
  depth = 0
): Promise<boolean> {
  const state = depth > MAX_DEPTH ? undefined : await stateOf(stackName);
  if (state === undefined) return false;
  for (const [id, row] of Object.entries(state.resources)) {
    if (unsettledPropertiesOf(row).size > 0) return false;
    if (row.resourceType !== NESTED_STACK_TYPE || !isMarkedChildRow(row)) continue;
    if (!isUnsettledRow(row)) return false;
    if (!(await holdsOnlyReverted(nestedChildStackName(stackName, id), stateOf, depth + 1))) {
      return false;
    }
  }
  return true;
}

/** A nested stack and each resource that a run of it can have updated, by the plan's own rule. */
function withReaders(logicalId: string, template: CloudFormationTemplate): string[] {
  const resources = Object.entries(template.Resources ?? {});
  const moved = new Map([[logicalId, new Set<string>()]]);
  for (let again = true; again;) {
    again = false;
    for (const [id, { Properties }] of resources) {
      for (const [property, value] of Object.entries(Properties ?? {})) {
        if (id === logicalId || moved.get(id)?.has(property) === true) continue;
        const reads = [...getAttRefsForPromotion(value)].some(([from, attributes]) => {
          const type = template.Resources?.[from]?.Type;
          return (
            moved.has(from) &&
            readsMovingAttribute(type, attributes, moved.get(from), () => undefined)
          );
        });
        if (!reads) continue;
        moved.set(id, (moved.get(id) ?? new Set()).add(property));
        again = true;
      }
    }
  }
  return [...moved.keys()];
}

/** Whether a resource reads a masked value of another stack that this run does not hold. */
export function lacksElsewhereIn(
  engine: DeployEngine,
  { template, conditions, context }: Pick<Plan, 'template' | 'conditions' | 'context'>
): (logicalId: string) => Promise<boolean> {
  const answers = new Map<string, Promise<boolean>>();
  const ask = async (logicalId: string): Promise<boolean> => {
    const resourceType = template.Resources?.[logicalId]?.Type ?? '';
    const found = await findMaskedCrossStackReads({
      changes: new Map([[logicalId, { logicalId, changeType: 'UPDATE', resourceType }]]),
      template,
      conditions,
      resolve: (node, reads, servesHeld) =>
        engine.resolver.resolve(node, {
          ...context,
          redactedAttributeReads: reads,
          ...(servesHeld === true && { servesHeldOutputs: true as const }),
          recordedSecretValues: new Map(),
          // Its own: the plan compares by what the reads of the deploy recorded.
          recordedImports: [],
          recordedOutputReads: [],
          crossStackReads: new Map(),
          subFloorNoEchoReads: new Set(context.subFloorNoEchoReads),
        }),
    });
    return found.some(({ identity }) => identity !== true);
  };
  return (logicalId) => {
    const answer = answers.get(logicalId) ?? ask(logicalId);
    answers.set(logicalId, answer);
    return answer;
  };
}

interface Plan {
  state: StackState;
  template: CloudFormationTemplate;
  conditions: Record<string, boolean>;
  stackName: string;
  context: ResolverContext;
}

/**
 * The unfinished nested stacks this deploy leaves as they are: only a rollback left them so, and
 * a run would make the deploy refuse a resource for a masked value that this deploy does not have.
 */
export async function nestedStacksToLeave(
  engine: DeployEngine,
  unfinished: ReadonlySet<string>,
  plan: Plan,
  scope: MaskedReadScope
): Promise<ReadonlySet<string>> {
  const { state, template, conditions, stackName } = plan;
  const { stackRegion: region, stateBackend } = engine;
  const left = new Map<string, string>();
  // A dry run that resolves no outputs cannot tell whether the deploy produces the value.
  const decides = !engine.options.dryRun || engine.options.onOutputsPlanned !== undefined;
  const lackingReaderOf = async (logicalId: string): Promise<string | undefined> => {
    const notRun = new Set(left.keys());
    for (const id of withReaders(logicalId, template)) {
      if (await lacksMaskedValue(id, { ...scope, notRun }, conditions)) return id;
    }
    return undefined;
  };
  const marked = [...unfinished].filter((id) => isUnsettledRow(state.resources[id]));
  // One left as it is gives no output, which another can need.
  for (let again = decides; again;) {
    again = false;
    for (const logicalId of marked) {
      const reader = left.has(logicalId) ? undefined : await lackingReaderOf(logicalId);
      if (reader === undefined) continue;
      const only = await runsOnlyForReverted({
        logicalId,
        state,
        template,
        stackName,
        region,
        stateOf: scope.stateOf,
        loadJournal: (name, at) => stateBackend.loadRollbackJournal(name, at),
      });
      if (!only) continue;
      left.set(logicalId, reader);
      again = true;
    }
  }
  for (const logicalId of unfinished) {
    const reader = left.get(logicalId);
    if (reader === undefined) {
      engine.logger.info(unfinishedChildNote(logicalId));
      continue;
    }
    engine.logger.warn(leftBehindWarning(logicalId, reader));
    engine.options.onNestedStackLeftBehind?.();
  }
  return new Set(left.keys());
}

function leftBehindWarning(logicalId: string, reader: string): string {
  const why =
    reader === logicalId
      ? 'its Parameters read a value that cdkd stores masked'
      : safeMsg`${reader}, which reads from it, also reads a value that cdkd stores masked`;
  return (
    safeMsg`${logicalId}: its resources may still hold a value that a deploy sent before it was rolled back. ` +
    `This deploy does not run the nested stack again to put it back, because ${why} and this deploy does not have. ` +
    `To put it back, deploy this stack together with the stack that value comes from, or change the resource that gives it.`
  );
}
