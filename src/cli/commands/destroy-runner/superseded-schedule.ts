import type { DagBuilder } from '../../../analyzer/dag-builder.js';
import {
  namesRetainedTarget,
  retainedReferences,
  typesDeletedBefore as mustDeleteBefore,
} from '../../../analyzer/implicit-delete-deps.js';
import { lambdaVpcNames, namesVpcTarget } from '../../../analyzer/lambda-vpc-deps.js';
import {
  supersededDeleteDependencies,
  supersededDependentsFirst,
  supersededResourcesOf,
} from '../../../deployment/superseded-resources.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import type { StackState, SupersededResourceRecord } from '../../../types/state.js';

type Row = SupersededResourceRecord;
interface CurrentOrder {
  dagBuilder: DagBuilder;
  graph: ReturnType<DagBuilder['buildGraph']>;
  executionLevels: string[][];
}

interface Bounds {
  /** Current resources that must go before or after this old copy. */
  before: Set<string>;
  after: Set<string>;
}

/**
 * A current user and a current target of an old copy may share a level,
 * or even be on the wrong levels (#8260). Project every current -> old
 * chain -> current path onto a copy of the graph used to compute levels.
 * The slots themselves enforce the path at execution time. Never change
 * the graph that determines which deletes a failed delete blocks.
 */
function levelsWithOldCopies(
  order: CurrentOrder,
  bounds: ReadonlyMap<Row, Bounds>,
  dependencies: ReadonlyMap<Row, ReadonlySet<Row>>
): string[][] {
  const { graph, dagBuilder } = order;
  let projected: CurrentOrder['graph'] | undefined;
  for (const [row, { before }] of bounds) {
    if (before.size === 0) continue;
    const chain = new Set([row]);
    for (const copy of chain) {
      for (const next of dependencies.get(copy)!) chain.add(next);
      for (const target of bounds.get(copy)!.after) {
        // Edges in a creation graph point from target to user. A real
        // conflict keeps the original order and the late retry below.
        const current = projected ?? graph;
        const earlier = dagBuilder.getAllDependencies(current, target);
        for (const user of before) {
          if (user === target || earlier.has(user) || current.hasEdge(target, user)) continue;
          projected ??= graph.filterNodes(() => true);
          projected.setEdge(target, user);
        }
      }
    }
  }
  return projected ? dagBuilder.getExecutionLevels(projected) : order.executionLevels;
}

/**
 * go-to-k/cdkd#7073: slot k in DELETION order runs before step k. The
 * last slot follows all current resources. Put each old copy immediately
 * before its earliest target, after every user that may still need it.
 * A replacement's own step says nothing about who uses the old copy:
 * unrelated chains can delay that step. Keep its direct dependents as
 * bounds instead, including a failed deploy's references to the old id.
 * A custom resource only joins the walk for a retry (#6117).
 */
export function scheduleSupersededDeletes(
  state: Pick<StackState, 'resources' | 'supersededResources'>,
  order: CurrentOrder,
  retryLate: ReadonlySet<Row>
): { executionLevels: string[][]; slots: Row[][] } {
  const rows = supersededResourcesOf(state).filter(
    (row) => !isCustomResourceType(row.state.resourceType) || retryLate.has(row)
  );
  // No row, no work: an ordinary destroy pays nothing for this.
  if (rows.length === 0) return { executionLevels: order.executionLevels, slots: [] };
  const { resources } = state;
  const dependencies = supersededDeleteDependencies(rows);
  const retained = new Map<string, ReadonlySet<string>>();
  for (const [id, resource] of Object.entries(resources)) {
    if (resource) retained.set(id, retainedReferences(resource));
  }
  const bounds = new Map<Row, Bounds>();
  for (const row of rows) {
    const own = resources[row.logicalId];
    const dependents = new Set(order.dagBuilder.getDirectDependents(order.graph, row.logicalId));
    const before = new Set<string>();
    const after = new Set<string>();
    bounds.set(row, { before, after });
    const deps: unknown = row.state.dependencies;
    if (Array.isArray(deps)) {
      for (const dep of deps) {
        if (typeof dep === 'string' && dep !== row.logicalId && retained.has(dep)) after.add(dep);
      }
    }
    const mustFollow = mustDeleteBefore(row.state.resourceType);
    const rowVpcNames = lambdaVpcNames(row.state);
    const rowRetained = retainedReferences(row.state);
    for (const [logicalId, references] of retained) {
      const record = resources[logicalId]!;
      if (
        mustDeleteBefore(record.resourceType).includes(row.state.resourceType) ||
        namesVpcTarget(rowVpcNames, logicalId, record) ||
        namesRetainedTarget(rowRetained, record)
      ) {
        after.add(logicalId);
      }
      // A physical reference to the replacement alone does not also name
      // this old copy. A recorded logical dependency remains a lower bound,
      // including when the current copy is missing.
      const vpcNames = lambdaVpcNames(record);
      if (
        mustFollow.includes(record.resourceType) ||
        namesVpcTarget(vpcNames, row.logicalId, row.state) ||
        namesRetainedTarget(references, row.state) ||
        (dependents.has(logicalId) &&
          own &&
          !namesRetainedTarget(references, own) &&
          !namesVpcTarget(vpcNames, row.logicalId, own)) ||
        (Array.isArray(record.dependencies) && record.dependencies.includes(row.logicalId))
      ) {
        before.add(logicalId);
      }
    }
  }

  const executionLevels = levelsWithOldCopies(order, bounds, dependencies);
  const last = executionLevels.length;
  // The deletion step of each stack resource: the walk runs the levels in reverse.
  const stepOf = new Map<string, number>();
  executionLevels.forEach((level, index) => {
    for (const logicalId of level) stepOf.set(logicalId, last - 1 - index);
  });

  const slot = new Map<SupersededResourceRecord, number>();
  const lowerOf = new Map<SupersededResourceRecord, number>();
  // Rows held after the walk (bounds crossed): they never move earlier.
  const atEnd = new Set<SupersededResourceRecord>();
  for (const row of rows) {
    const { before, after } = bounds.get(row)!;
    let upper = last;
    let lower = 0;
    for (const id of after) upper = Math.min(upper, stepOf.get(id)!);
    for (const id of before) lower = Math.max(lower, stepOf.get(id)! + 1);
    lowerOf.set(row, lower);
    slot.set(row, lower <= upper ? upper : last);
    if (lower > upper) atEnd.add(row);
  }

  // A row is deleted no later than a row it depends on. Moving it earlier
  // never passes its own lower bound: where it would, both rows go after the
  // walk, as crossed bounds do, and so does every row a held row depends on.
  // Terminates: `atEnd` only grows, and any other slot only decreases.
  let changed = true;
  const holdAtEnd = (row: SupersededResourceRecord): void => {
    if (atEnd.has(row)) return;
    atEnd.add(row);
    slot.set(row, last);
    changed = true;
  };
  while (changed) {
    changed = false;
    for (const row of rows) {
      for (const other of dependencies.get(row)!) {
        if (atEnd.has(row)) {
          holdAtEnd(other);
          continue;
        }
        const target = slot.get(other)!;
        if (target >= slot.get(row)!) continue;
        if (target >= lowerOf.get(row)!) {
          slot.set(row, target);
          changed = true;
        } else {
          holdAtEnd(row);
          holdAtEnd(other);
        }
      }
    }
  }

  const slots: SupersededResourceRecord[][] = Array.from({ length: last + 1 }, () => []);
  for (const row of supersededDependentsFirst(rows, dependencies)) slots[slot.get(row)!]!.push(row);
  return { executionLevels, slots };
}
