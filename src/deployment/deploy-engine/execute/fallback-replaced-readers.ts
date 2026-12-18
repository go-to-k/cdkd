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
 * go-to-k/cdkd#7081 / #7315: an in-place UPDATE row replaced `replacedId`
 * with a resource that is not the old one under its id -- the update-failure
 * fallback's replacement, or a provider `update()` that re-created it under a
 * new physical id (an IAM role renamed by the prefix migration). The diff saw
 * an in-place UPDATE row, so it promoted none of its readers: a `NO_CHANGE` reader would
 * keep the deleted id, in AWS and in state. Run the diff's own replacement
 * passes now, seeded with `replacedId` as a forced replacement and scoped to
 * the rows that transitively read it, exactly as a planned replacement's
 * readers are promoted: an in-place update where the referencing property is
 * mutable, a replacement where it is create-only (whose own readers follow),
 * and the in-place attribute pass after it. A promoted replacement goes
 * through the replacement arm, so the stateful guard
 * (`--force-stateful-recreation`) applies to it there.
 *
 * Called when the replacement's node completes, before the executor can
 * dispatch any reader: every reader depends on it, so none has started, and
 * a row the passes mutate is a pending node or a `NO_CHANGE` row. The latter
 * are added to the running executor. Speculative promotion is safe for the
 * reason it is in the diff: the engine re-resolves a promoted row and sends
 * nothing (or lowers a create-only ceiling) when its value did not move.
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

/**
 * go-to-k/cdkd#8609: the readers {@link enqueueReadersOfInPlaceReplacement}
 * would REPLACE if `replacedId` were replaced now, for the late question that
 * decides it: the same passes over COPIES of the plan's rows, so nothing in
 * the plan moves. Each is returned as the replacement row it would become (a
 * ceiling counts: it is a possible replacement).
 */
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

/**
 * The diff's replacement passes, seeded with `replacedId` as a forced
 * replacement and scoped to the rows of `changes` that transitively read it.
 * The rows are promoted IN `changes`; `undefined` when nothing can be.
 */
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

  // The reference edges the diff walks: `Ref` / `Fn::GetAtt` / `Fn::Sub` and
  // the intrinsics nesting them, plus the raw `Fn::GetAtt` reads.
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
      const refs = DiffCalculator.extractGetAttRefs(propValue);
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

  // Only the readers (and the seed): the passes seed from every replacing
  // row they are given, and the rest of the plan was promoted already.
  const readers = new Map<string, ResourceChange>();
  for (const id of reached) {
    const change = changes.get(id);
    if (change !== undefined) readers.set(id, change);
  }
  // Only an unchanged or in-place row can be promoted: a reader the plan
  // creates (or deletes) already resolves against the new id, so a reach of
  // only such rows loads nothing.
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
  // Taken after the await, with the passes below in the same synchronous
  // stretch: another completion running meanwhile (a second fallback, a lost
  // child) may have promoted a shared reader, which is then not added twice.
  const before = new Map([...readers].map(([id, change]) => [id, change.changeType]));
  // A row already in the plan as an in-place UPDATE that these passes turn
  // into a replacement is named too, so its `Replacing` line has a cause.
  const replacingBefore = new Set(
    [...readers]
      .filter(([, change]) => (change.propertyChanges ?? []).some((pc) => pc.requiresReplacement))
      .map(([id]) => id)
  );
  // The in-place attribute pass reads the replaced row's own (in-place)
  // property changes as an in-place upstream; the replacement pass already
  // promoted every reader of it, so the pass sees only its readers.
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
  // As the diff does after its passes: a resource replaced anyway carries no
  // provider-replacement mark.
  dropSupersededProviderReplacements(readers);
  return { readers, before, replacingBefore };
}
