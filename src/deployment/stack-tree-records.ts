import { getCurrentNestedStackContext } from '../provisioning/nested-stack-context.js';
import { markNotGone } from '../provisioning/not-gone.js';
import type { ResourceState } from '../types/state.js';
import {
  type AppStackRef,
  getAppStackRecords,
  rootStackOf,
  sharedAcrossStacks,
} from './app-stack-records.js';
import { getNestedCleanupQueue, type Records } from './nested-cleanup-scope.js';
import { TREE_SHARED_TYPES } from './shared-id-types.js';
import { getStackRecords, type StackRecordsView, type StackWrite } from './stack-records-scope.js';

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
async function otherStacksRecords(): Promise<(() => Records) | undefined> {
  const context = getCurrentNestedStackContext();
  const own = getStackRecords();
  if (context === undefined || own === undefined) return undefined;
  const tree = getNestedCleanupQueue()?.tree;
  if (tree === undefined && own.destroying === true && own.replaying !== true) return undefined;
  const self = own.stackName ?? context.parentStackName;
  const views = tree?.views ?? new Map<string, StackRecordsView>();
  // Without a deploy around it, a replay changes the saved states as it goes: read them each time.
  const saved = tree?.saved ?? (own.replaying === true ? new Map() : savedStatesOf(own));

  // A failed deploy ends with the records it started from.
  const keptBy = (view: StackRecordsView): Records => [
    ...(own.replaying === true ? (view.previous ?? view.survivors) : view.survivors)(),
  ];
  const recordsOf = (stack: string): Promise<Records> => {
    const view = stack === self ? own : views.get(stack);
    if (view !== undefined) return Promise.resolve(keptBy(view));
    let read = saved.get(stack);
    if (read === undefined) {
      read = context.stateBackend
        .getState(stack, context.parentRegion)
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

  const found = new Map<string, Records>();
  const seen = new Set<string>();
  const walk = async (stack: string): Promise<void> => {
    if (seen.has(stack)) return;
    seen.add(stack);
    const records = await recordsOf(stack);
    if (stack !== self) found.set(stack, records);
    const view = stack === self ? own : views.get(stack);
    await Promise.all(nestedStacksOf(stack, records, view).map(walk));
  };
  await Promise.all([self.split('~')[0]!, self, ...views.keys()].map(walk));
  if (found.size === 0 && [...views.keys()].every((stack) => stack === self)) return undefined;
  // Read again at each question: a stack that runs beside this one records as it goes.
  return () =>
    [...new Set([...found.keys(), ...views.keys()])]
      .filter((stack) => stack !== self)
      .flatMap((stack) => {
        const view = views.get(stack);
        const records = view === undefined ? found.get(stack)! : keptBy(view);
        // A moved construct can keep its logical id.
        return [...records].map(([logicalId, record]): readonly [string, ResourceState] => [
          `${stack}/${logicalId}`,
          record,
        ]);
      });
}

/** The top-level stack of the one these records are of. */
export function ownRootStack(): AppStackRef | undefined {
  const context = getCurrentNestedStackContext();
  if (context === undefined) return undefined;
  const self = getStackRecords()?.stackName ?? context.parentStackName;
  return { stackName: rootStackOf(self), region: context.parentRegion };
}

async function otherAppStacksRecords(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined
): Promise<(() => Records) | undefined> {
  const app = getAppStackRecords();
  if (app === undefined || !sharedAcrossStacks(resourceType, provisionedBy)) return undefined;
  const root = ownRootStack();
  return root && app.othersOf(root, resourceType);
}

function writesOf(stack: string, view: StackRecordsView): Array<readonly [string, StackWrite]> {
  const recorded = new Map(view.recorded?.() ?? []);
  return [...(view.inFlight?.() ?? [])].map(({ logicalId, resourceType, properties }) => {
    const before = recorded.get(logicalId);
    const written = properties();
    return [
      `${stack}/${logicalId}`,
      { resourceType, ...(before && { before }), ...(written && { properties: written }) },
    ] as const;
  });
}

function undoneBy(stack: string, view: StackRecordsView): Array<readonly [string, ResourceState]> {
  const before = new Set([...(view.previous?.() ?? [])].map(([logicalId]) => logicalId));
  return [...(view.recorded?.() ?? [])]
    .filter(
      ([logicalId, { deletionPolicy, updateReplacePolicy }]) =>
        // A rollback deletes what `RetainExceptOnCreate` created.
        (before.has(logicalId) ? updateReplacePolicy : deletionPolicy) !== 'Retain'
    )
    .map(([logicalId, record]) => [`${stack}/${logicalId}`, record] as const);
}

/**
 * This stack's records, whose survivors also count the other stacks of its nested tree and, for a
 * type another stack's create takes over, those of the app. Any Cloud Control create may overwrite
 * an existing object and return its id, so every such copy asks.
 */
export async function treeRecordsFor(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined
): Promise<StackRecordsView | undefined> {
  const own = getStackRecords();
  if (own === undefined || (provisionedBy !== 'cc-api' && !TREE_SHARED_TYPES.has(resourceType))) {
    return own;
  }
  const [nested, app] = await Promise.all([
    otherStacksRecords(),
    otherAppStacksRecords(resourceType, provisionedBy),
  ]);
  if (nested === undefined && app === undefined) return own;
  const others = (): Records => [...(nested?.() ?? []), ...(app?.() ?? [])];
  const tree = getNestedCleanupQueue()?.tree;
  const views = tree?.views;
  const self = own.stackName ?? getCurrentNestedStackContext()?.parentStackName;
  return {
    ...own,
    own,
    survivors: () => [...own.survivors(), ...others()],
    // A rollback counts the records another stack goes back to.
    ...(own.replaying === true && {
      ...(tree && { leftByRollback: tree.leftByRollback }),
      undoneElsewhere: () =>
        [...(views ?? [])]
          .filter(([stack]) => stack !== self)
          .flatMap(([stack, view]) => undoneBy(stack, view)),
    }),
    ...(own.replaying !== true && {
      writing: () =>
        [...(views ?? [])]
          .filter(([, view]) => view.runKey !== own.runKey)
          .flatMap(([stack, view]) => writesOf(stack, view)),
      foundBefore: (holder) => {
        const at = holder.indexOf('/');
        const found = views?.get(holder.slice(0, at))?.previous?.();
        if (found === undefined) return undefined;
        const record = new Map(found).get(holder.slice(at + 1));
        return record ? { record } : {};
      },
    }),
    writtenFreshThisRun: (holder) => {
      const at = holder.indexOf('/');
      if (at < 0) return own.writtenFreshThisRun?.(holder) === true;
      // A rollback counts the record another stack goes back to, not the one this deploy wrote.
      if (own.replaying === true) return false;
      const view = views?.get(holder.slice(0, at));
      if (view !== undefined) return view.writtenFreshThisRun?.(holder.slice(at + 1)) === true;
      return getAppStackRecords()?.writtenFresh(holder) === true;
    },
  };
}
