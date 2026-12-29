import { getCurrentNestedStackContext } from '../provisioning/nested-stack-context.js';
import type { ResourceState } from '../types/state.js';
import { getNestedCleanupQueue, type Records } from './nested-cleanup-scope.js';
import { PROVIDER_SETTLED_SHARED_TYPES, SAME_ID_ON_CREATE_TYPES } from './shared-id-types.js';
import { getStackRecords, type StackRecordsView } from './stack-records-scope.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const savedByReplay = new WeakMap<object, Map<string, Promise<Records>>>();

function savedStatesOf(replay: StackRecordsView): Map<string, Promise<Records>> {
  const key = replay.runKey ?? replay;
  const saved = savedByReplay.get(key) ?? new Map<string, Promise<Records>>();
  savedByReplay.set(key, saved);
  return saved;
}

/**
 * Records of the other stacks of the nested tree that name their objects after this operation: AWS
 * may have answered a create in one stack with the object another made. A stack that did not run
 * now may still hold one from an interrupted deploy, so its saved state is read.
 */
async function otherStacksRecords(): Promise<Records> {
  const context = getCurrentNestedStackContext();
  const own = getStackRecords();
  if (context === undefined || own === undefined) return [];
  const tree = getNestedCleanupQueue()?.tree;
  // A replay without a deploy around it has only the saved states.
  if (tree === undefined && own.replaying !== true) return [];
  const self = own.stackName ?? context.parentStackName;
  const views = tree?.views ?? new Map<string, StackRecordsView>();
  const saved = tree?.saved ?? savedStatesOf(own);

  const recordsOf = (stack: string): Promise<Records> => {
    const view = stack === self ? own : views.get(stack);
    // A failed deploy ends with the records it started from.
    if (view !== undefined) {
      const kept = own.replaying === true ? (view.previous ?? view.survivors) : view.survivors;
      return Promise.resolve([...kept()]);
    }
    let read = saved.get(stack);
    if (read === undefined) {
      read = context.stateBackend
        .getState(stack, context.parentRegion)
        .then((found) => Object.entries(found?.state.resources ?? {}));
      saved.set(stack, read);
      read.catch(() => saved.delete(stack));
    }
    return read;
  };

  const out: Array<readonly [string, ResourceState]> = [];
  const walk = async (stack: string): Promise<void> => {
    const records = await recordsOf(stack);
    if (stack !== self) {
      // A moved construct can keep its logical id.
      for (const [logicalId, record] of records) out.push([`${stack}/${logicalId}`, record]);
    }
    await Promise.all(
      records
        .filter(([, record]) => record.resourceType === NESTED_STACK_TYPE)
        .map(([logicalId]) => walk(`${stack}~${logicalId}`))
    );
  };
  await walk(self.split('~')[0]!);
  return out;
}

/** This stack's records, whose survivors also count the other stacks of its nested tree. */
export async function treeRecordsFor(resourceType: string): Promise<StackRecordsView | undefined> {
  const own = getStackRecords();
  if (
    own === undefined ||
    !(SAME_ID_ON_CREATE_TYPES.has(resourceType) || PROVIDER_SETTLED_SHARED_TYPES.has(resourceType))
  ) {
    return own;
  }
  const others = await otherStacksRecords();
  if (others.length === 0) return own;
  return { ...own, survivors: () => [...own.survivors(), ...others] };
}
