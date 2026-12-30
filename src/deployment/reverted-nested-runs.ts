import { TemplateParser } from '../analyzer/template-parser.js';
import {
  CHILD_RECORD_CHANGED_KEY,
  isMarkedChildRow,
  withoutChildRecordMark,
} from '../state/nested-child-record.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import type { MaskedCrossStackRead } from './create-only-credential-reads.js';
import type { DeployEngine } from './deploy-engine.js';
import { nestedChildStackName } from './nested-child-journal.js';
import { recreateTargetIdsFor } from './recreate-target-promotion.js';
import {
  unfinishedChildSkippedWarning,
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

const isUnsettledRow = (row: ResourceState): boolean =>
  row.resourceType === NESTED_STACK_TYPE &&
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

/** Nothing of its own to send: every row is there for a value that a resource it reads may move. */
function onlyReads(change: ResourceChange): boolean {
  return (
    change.changeType === 'UPDATE' &&
    (change.attributeChanges?.length ?? 0) === 0 &&
    change.nestedStackTagsChanged !== true &&
    change.providerReplacement === undefined &&
    change.prefixRename === undefined &&
    change.nestedChildSsmKey !== true &&
    change.nestedChildOutsideRead !== true &&
    (change.propertyChanges ?? []).every(
      (row) =>
        (row.inPlacePropagated === true || row.noEchoPromoted === true) &&
        row.readProvenancePromoted !== true &&
        row.unmeasuredMove === undefined
    )
  );
}

/**
 * Takes out of the plan each of `refused` that is there only because a nested stack runs to send
 * again what a rollback could not put back, and what reads only those. Returns a warning for each
 * of `refused` it took out.
 */
async function leaveRevertedRuns(args: {
  changes: ReadonlyMap<string, ResourceChange>;
  refused: ReadonlySet<string>;
  template: CloudFormationTemplate;
  stackName: string;
  runsOnlyForReverted: (logicalId: string) => Promise<boolean>;
}): Promise<Map<string, string>> {
  const { changes, refused, template, stackName } = args;
  const parser = new TemplateParser();
  const left = new Map<string, string>();
  const gone = new Set<string>();
  const runsAgain = async (change: ResourceChange): Promise<boolean> =>
    change.nestedChildUnfinished === true && (await args.runsOnlyForReverted(change.logicalId));
  /** The planned resources that it reads; undefined: one of them can move a value. */
  const quietReads = async (id: string): Promise<string[] | undefined> => {
    const found: string[] = [];
    for (const read of parser.extractReferences(template.Resources?.[id]?.Properties)) {
      const change = changes.get(read);
      if (read === id || change === undefined) continue;
      if (gone.has(read)) found.push(read);
      if (change.changeType === 'NO_CHANGE') continue;
      const gives = change.nestedChildMaskedRead === true || (await runsAgain(change));
      if (!onlyReads(change) || !gives) return undefined;
      found.push(read);
    }
    return found;
  };
  for (let again = true; again;) {
    again = false;
    for (const change of changes.values()) {
      const { logicalId: id } = change;
      if (!onlyReads(change)) continue;
      const reads = await quietReads(id);
      if (reads === undefined) continue;
      if (refused.has(id)) {
        const nested = change.nestedChildHeal === true;
        if (nested ? !(await runsAgain(change)) : reads.length === 0) continue;
        left.set(
          id,
          nested ? unfinishedChildSkippedWarning(stackName, id) : leftReaderWarning(id, reads)
        );
      } else if (
        change.nestedChildHeal === true ||
        reads.length === 0 ||
        !reads.every((read) => gone.has(read))
      ) {
        continue;
      }
      change.changeType = 'NO_CHANGE';
      change.propertyChanges = [];
      delete change.nestedChildHeal;
      delete change.nestedChildUnfinished;
      gone.add(id);
      again = true;
    }
  }
  return left;
}

function leftReaderWarning(logicalId: string, reads: readonly string[]): string {
  return safeMsg`${logicalId}: not updated, although ${reads.join(', ')} may run again in this deploy: ${logicalId} also reads a value of another stack that cdkd stores masked. If a value it reads did change, deploy it together with that stack.`;
}

/** Whether it took a reader of another stack's masked value out of the plan: see above. */
export async function leaveReadersOfRevertedRuns(
  engine: DeployEngine,
  changes: ReadonlyMap<string, ResourceChange>,
  found: readonly MaskedCrossStackRead[],
  plan: { currentState: StackState; template: CloudFormationTemplate; stackName: string }
): Promise<boolean> {
  const { currentState: state, template, stackName } = plan;
  // Such a dry run cannot tell whether the deploy produces the value.
  if (engine.options.dryRun && engine.options.onOutputsPlanned === undefined) return false;
  const recreated = recreateTargetIdsFor(engine.options.recreateTargets, stackName);
  const refused = new Set(
    found
      .filter((read) => read.identity !== true && read.nestedRow === undefined)
      .map(({ consumer }) => consumer)
      .filter((consumer) => recreated?.has(consumer) !== true)
  );
  if (refused.size === 0) return false;
  const { stackRegion: region, stateBackend } = engine;
  const known = new Map<string, Promise<boolean>>();
  const ask = (logicalId: string): Promise<boolean> =>
    runsOnlyForReverted({
      logicalId,
      state,
      template,
      stackName,
      region,
      stateOf: async (name) =>
        (await stateBackend.getState(name, region, { readOnly: true }))?.state,
      loadJournal: (name, at) => stateBackend.loadRollbackJournal(name, at),
    });
  const left = await leaveRevertedRuns({
    changes,
    refused,
    template,
    stackName,
    runsOnlyForReverted: (logicalId) => {
      const answer = known.get(logicalId) ?? ask(logicalId);
      known.set(logicalId, answer);
      return answer;
    },
  });
  for (const [logicalId, warning] of left) {
    engine.logger.warn(warning);
    if (state.resources[logicalId]?.resourceType === NESTED_STACK_TYPE) {
      engine.options.onNestedStackLeftBehind?.();
    }
  }
  return left.size > 0;
}
