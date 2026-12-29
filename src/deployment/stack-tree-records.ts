import { getCurrentNestedStackContext } from '../provisioning/nested-stack-context.js';
import { markNotGone } from '../provisioning/not-gone.js';
import type { ResourceState } from '../types/state.js';
import { getNestedCleanupQueue, type Records } from './nested-cleanup-scope.js';
import { TREE_SHARED_TYPES } from './shared-id-types.js';
import { getStackRecords, type StackRecordsView } from './stack-records-scope.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const savedByView = new WeakMap<StackRecordsView, Map<string, Promise<Records>>>();

function savedStatesOf(view: StackRecordsView): Map<string, Promise<Records>> {
  const saved = savedByView.get(view) ?? new Map<string, Promise<Records>>();
  savedByView.set(view, saved);
  return saved;
}

/** Includes the row of a nested stack still being written, whose own stacks already hold records. */
function nestedStacksOf(stack: string, records: Records, view?: StackRecordsView): string[] {
  const removed = new Set([...(view?.removing?.() ?? [])].map(([logicalId]) => logicalId));
  const written = [...(view?.recorded?.() ?? [])].filter(([logicalId]) => !removed.has(logicalId));
  return [...records, ...written]
    .filter(([, record]) => record.resourceType === NESTED_STACK_TYPE)
    .map(([logicalId]) => `${stack}~${logicalId}`);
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
  if (tree === undefined && own.destroying === true && own.replaying !== true) return [];
  const self = own.stackName ?? context.parentStackName;
  const views = tree?.views ?? new Map<string, StackRecordsView>();
  // Without a deploy around it, a replay changes the saved states as it goes: read them each time.
  const saved = tree?.saved ?? (own.replaying === true ? new Map() : savedStatesOf(own));

  const recordsOf = (stack: string): Promise<Records> => {
    const view = stack === self ? own : views.get(stack);
    // A failed deploy ends with the records it started from.
    if (view !== undefined) {
      const kept = own.replaying === true ? (view.previous ?? view.survivors) : view.survivors;
      return Promise.resolve([...kept()]);
    }
    let read = saved.get(stack);
    if (read === undefined) {
      const at = tree?.keptAs.get(stack) ?? stack;
      read = context.stateBackend
        .getState(at, context.parentRegion)
        .then((found) => {
          // A nested stack being kept may have moved to its new name during the read.
          const now = tree?.keptAs.get(stack) ?? stack;
          if (found !== null || now === at) return found;
          return context.stateBackend.getState(now, context.parentRegion);
        })
        .then((found) => Object.entries(found?.state.resources ?? {}))
        // Its text names the other stack, whose id can spell a not-found code.
        .catch((error: unknown) => {
          throw markNotGone(error);
        });
      saved.set(stack, read);
      read.catch(() => saved.delete(stack));
    }
    return read;
  };

  const out: Array<readonly [string, ResourceState]> = [];
  const seen = new Set<string>();
  const walk = async (stack: string): Promise<void> => {
    if (seen.has(stack)) return;
    seen.add(stack);
    const records = await recordsOf(stack);
    if (stack !== self) {
      // A moved construct can keep its logical id.
      for (const [logicalId, record] of records) out.push([`${stack}/${logicalId}`, record]);
    }
    const view = stack === self ? own : views.get(stack);
    await Promise.all(nestedStacksOf(stack, records, view).map(walk));
  };
  await Promise.all(
    [self.split('~')[0]!, self, ...views.keys(), ...(tree?.keptAs.keys() ?? [])].map(walk)
  );
  return out;
}

/** This stack's records, whose survivors also count the other stacks of its nested tree. */
export async function treeRecordsFor(resourceType: string): Promise<StackRecordsView | undefined> {
  const own = getStackRecords();
  if (own === undefined || !TREE_SHARED_TYPES.has(resourceType)) return own;
  const others = await otherStacksRecords();
  if (others.length === 0) return own;
  const views = getNestedCleanupQueue()?.tree.views;
  return {
    ...own,
    survivors: () => [...own.survivors(), ...others],
    writtenFreshThisRun: (holder) => {
      const at = holder.indexOf('/');
      if (at < 0) return own.writtenFreshThisRun?.(holder) === true;
      // A rollback counts the record another stack goes back to, not the one this deploy wrote.
      const view = own.replaying === true ? undefined : views?.get(holder.slice(0, at));
      return view?.writtenFreshThisRun?.(holder.slice(at + 1)) === true;
    },
  };
}
