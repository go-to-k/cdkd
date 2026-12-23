import { getAttRefsForPromotion } from '../../../analyzer/diff-calculator/in-place-promotion.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import { dropSupersededProviderReplacements } from '../../../analyzer/diff-calculator/provider-replacement.js';
import { TemplateParser } from '../../../analyzer/template-parser.js';
import type { ResourceChange } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DagExecutor } from '../../dag-executor.js';
import { addPromotedNodes } from './lost-children.js';
import type { DeployRun } from './run.js';

/**
 * Runs when the replacing node completes, before any reader dispatches, so readers of the old id
 * get promoted.
 */
export async function enqueueReadersOfInPlaceReplacement(
  run: DeployRun,
  executor: DagExecutor<ResourceChange>,
  replacedId: string
): Promise<void> {
  const { engine, changes, template, progress } = run;
  const passes = await promoteReadersOf(engine.diffCalculator, changes, template, replacedId);
  if (passes === undefined) return;
  const { readers, before, replacingBefore } = passes;

  const promoted: string[] = [];
  for (const [id, change] of readers) {
    if (change.changeType !== 'UPDATE') continue;
    const replacing = (change.propertyChanges ?? []).some((pc) => pc.requiresReplacement);
    if (before.get(id) !== 'NO_CHANGE') {
      if (replacing && !replacingBefore.has(id)) {
        engine.logger.info(
          safeMsg`  ${id} reads ${replacedId}, which its in-place update replaced: replacing it instead of updating it in place (a create-only property holds the reference)`
        );
      }
      continue;
    }
    promoted.push(id);
    engine.logger.info(
      replacing
        ? safeMsg`  ${id} reads ${replacedId}, which its in-place update replaced: replacing it too (a create-only property holds the reference)`
        : safeMsg`  ${id} reads ${replacedId}, which its in-place update replaced: updating it`
    );
  }
  if (promoted.length === 0) return;
  if (progress) progress.total += promoted.length;
  addPromotedNodes(run, executor, promoted);
}

/** Runs over copies of the rows, so the plan is not mutated. */
export async function previewReadersReplacedBy(
  diff: DiffCalculator,
  plan: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  replacedId: string
): Promise<ResourceChange[]> {
  const copies = new Map<string, ResourceChange>();
  for (const [id, change] of plan) {
    copies.set(id, {
      ...change,
      ...(change.propertyChanges !== undefined && {
        propertyChanges: change.propertyChanges.map((pc) => ({ ...pc })),
      }),
    });
  }
  const passes = await promoteReadersOf(diff, copies, template, replacedId);
  if (passes === undefined) return [];
  return [...passes.readers]
    .filter(
      ([id, change]) =>
        !passes.replacingBefore.has(id) &&
        (change.propertyChanges ?? []).some((pc) => pc.requiresReplacement)
    )
    .map(([, change]) => change);
}

async function promoteReadersOf(
  diff: DiffCalculator,
  changes: Map<string, ResourceChange>,
  template: CloudFormationTemplate,
  replacedId: string
): Promise<
  | {
      readers: Map<string, ResourceChange>;
      before: Map<string, ResourceChange['changeType']>;
      replacingBefore: Set<string>;
    }
  | undefined
> {
  const replaced = changes.get(replacedId);
  if (replaced === undefined) return undefined;
  const resources = template.Resources ?? {};
  const parser = new TemplateParser();

  const rawGetAttRefs = new Map<string, Map<string, Map<string, Set<string>>>>();
  const readersOf = new Map<string, Set<string>>();
  const addEdge = (referencedId: string, readerId: string): void => {
    if (referencedId === readerId) return;
    let readers = readersOf.get(referencedId);
    if (readers === undefined) {
      readers = new Set();
      readersOf.set(referencedId, readers);
    }
    readers.add(readerId);
  };
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.Type === 'AWS::CDK::Metadata') continue;
    const perProp = new Map<string, Map<string, Set<string>>>();
    for (const [propKey, propValue] of Object.entries(resource.Properties ?? {})) {
      for (const referencedId of parser.extractReferences(propValue)) {
        addEdge(referencedId, logicalId);
      }
      const refs = getAttRefsForPromotion(propValue);
      if (refs.size > 0) perProp.set(propKey, refs);
      for (const referencedId of refs.keys()) addEdge(referencedId, logicalId);
    }
    if (perProp.size > 0) rawGetAttRefs.set(logicalId, perProp);
  }

  const reached = new Set<string>();
  const queue = [replacedId];
  while (queue.length > 0) {
    for (const readerId of readersOf.get(queue.shift()!) ?? []) {
      if (readerId === replacedId || reached.has(readerId)) continue;
      reached.add(readerId);
      queue.push(readerId);
    }
  }
  if (reached.size === 0) return undefined;

  const readers = new Map<string, ResourceChange>();
  for (const id of reached) {
    const change = changes.get(id);
    if (change !== undefined) readers.set(id, change);
  }
  const promotable = (change: ResourceChange): boolean =>
    change.changeType === 'NO_CHANGE' || change.changeType === 'UPDATE';
  if (![...readers.values()].some(promotable)) return undefined;
  const scope = new Map<string, ResourceChange>([[replacedId, replaced], ...readers]);
  const forced: ReadonlySet<string> = new Set([replacedId]);

  const syntheticCreateOnlyPaths = await diff.loadSyntheticCreateOnlyPaths(
    scope,
    template,
    rawGetAttRefs,
    undefined,
    forced
  );
  // Snapshot after the await, in one sync stretch with the passes: another completion may promote
  // a shared reader.
  const before = new Map([...readers].map(([id, change]) => [id, change.changeType]));
  const replacingBefore = new Set(
    [...readers]
      .filter(([, change]) => (change.propertyChanges ?? []).some((pc) => pc.requiresReplacement))
      .map(([id]) => id)
  );
  do {
    diff.promoteReplacementDependents(scope, template, syntheticCreateOnlyPaths, forced);
  } while (
    diff.promoteInPlaceAttributeDependents(
      readers,
      template,
      rawGetAttRefs,
      syntheticCreateOnlyPaths
    )
  );
  dropSupersededProviderReplacements(readers);
  return { readers, before, replacingBefore };
}
