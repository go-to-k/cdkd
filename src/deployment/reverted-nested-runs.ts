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
import { findMaskedCrossStackReads } from './create-only-credential-reads.js';
import type { DeployEngine } from './deploy-engine.js';
import { nestedChildStackName } from './nested-child-journal.js';
import type { ResolverContext } from './intrinsic-function-resolver.js';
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

/** A resource and each that reads it, directly or through another. */
function withReaders(logicalId: string, template: CloudFormationTemplate): string[] {
  const parser = new TemplateParser();
  const reads = Object.entries(template.Resources ?? {}).map(
    ([id, { Properties }]) => [id, parser.extractReferences(Properties)] as const
  );
  const found = new Set([logicalId]);
  for (const from of found) {
    for (const [id, read] of reads) if (read.has(from)) found.add(id);
  }
  return [...found];
}

/**
 * The unfinished nested stacks this deploy runs again. One that only a rollback left so is not run
 * where that would make the deploy refuse a reader for another stack's masked value.
 */
export async function nestedStacksToFinish(
  engine: DeployEngine,
  unfinished: ReadonlySet<string>,
  plan: {
    state: StackState;
    template: CloudFormationTemplate;
    conditions: Record<string, boolean>;
    stackName: string;
    context: ResolverContext;
  }
): Promise<ReadonlySet<string>> {
  const { state, template, conditions, stackName, context } = plan;
  const { stackRegion: region, stateBackend } = engine;
  const run = new Set<string>();
  const maskedReaderOf = async (logicalId: string): Promise<string | undefined> => {
    const readers = withReaders(logicalId, template).filter((id) =>
      Object.hasOwn(state.resources, id)
    );
    const changes = readers.map((id): [string, ResourceChange] => [
      id,
      { logicalId: id, changeType: 'UPDATE', resourceType: state.resources[id]!.resourceType },
    ]);
    const found = await findMaskedCrossStackReads({
      changes: new Map(changes),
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
    return found.find(({ identity }) => identity !== true)?.consumer;
  };
  // A dry run that resolves no outputs cannot tell whether the deploy produces the value.
  const decides = !engine.options.dryRun || engine.options.onOutputsPlanned !== undefined;
  for (const logicalId of unfinished) {
    const row = state.resources[logicalId];
    const reader =
      decides && row !== undefined && isUnsettledRow(row)
        ? await maskedReaderOf(logicalId)
        : undefined;
    if (
      reader === undefined ||
      !(await runsOnlyForReverted({
        logicalId,
        state,
        template,
        stackName,
        region,
        stateOf: async (name) =>
          (await stateBackend.getState(name, region, { readOnly: true }))?.state,
        loadJournal: (name, at) => stateBackend.loadRollbackJournal(name, at),
      }))
    ) {
      engine.logger.info(unfinishedChildNote(logicalId));
      run.add(logicalId);
      continue;
    }
    engine.logger.warn(leftBehindWarning(logicalId, reader));
    engine.options.onNestedStackLeftBehind?.();
  }
  return run;
}

function leftBehindWarning(logicalId: string, reader: string): string {
  const why =
    reader === logicalId
      ? 'its Parameters read a value of another stack that cdkd stores masked'
      : safeMsg`${reader}, which reads its outputs, also reads a value of another stack that cdkd stores masked`;
  return (
    safeMsg`${logicalId}: its resources may still hold a value that a deploy sent before it was rolled back. ` +
    `This deploy does not run the nested stack again to put it back, because ${why}. ` +
    `To put it back, deploy this stack together with that one.`
  );
}
