import { literalUsersOfAccessKeyRecord } from '../../../analyzer/access-key-user-edge.js';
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
  supersededWaitsFor,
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
  before: Set<string>;
  after: Set<string>;
}

/** Project onto a copy: never change the graph that decides which deletes a failed delete blocks. */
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

/** Slot k, in deletion order, runs before step k; the last slot follows all current resources. */
export function scheduleSupersededDeletes(
  state: Pick<StackState, 'resources' | 'supersededResources'>,
  order: CurrentOrder,
  retryLate: ReadonlySet<Row>
): { executionLevels: string[][]; slots: Row[][] } {
  const rows = supersededResourcesOf(state).filter(
    (row) => !isCustomResourceType(row.state.resourceType) || retryLate.has(row)
  );
  if (rows.length === 0) return { executionLevels: order.executionLevels, slots: [] };
  const { resources } = state;
  const dependencies = supersededDeleteDependencies(rows);
  const retained = new Map<string, ReadonlySet<string>>();
  for (const [id, resource] of Object.entries(resources)) {
    if (resource) retained.set(id, retainedReferences(resource));
  }
  const bounds = new Map<Row, Bounds>();
  const waiting = new Set<Row>();
  for (const row of rows) {
    const own = resources[row.logicalId];
    const dependents = new Set(order.dagBuilder.getDirectDependents(order.graph, row.logicalId));
    // An id another type's record names is free only once that record is deleted.
    const awaited = supersededWaitsFor(row, resources).filter((id) => retained.has(id));
    const before = new Set(awaited);
    if (before.size > 0) waiting.add(row);
    const after = new Set<string>();
    bounds.set(row, { before, after });
    const deps: unknown = row.state.dependencies;
    if (Array.isArray(deps)) {
      for (const dep of deps) {
        if (typeof dep === 'string' && dep !== row.logicalId && retained.has(dep)) after.add(dep);
      }
    }
    if (row.state.resourceType === 'AWS::IAM::AccessKey') {
      const rowKey = '\u0000row';
      for (const user of literalUsersOfAccessKeyRecord(
        { ...resources, [rowKey]: row.state },
        rowKey
      )) {
        after.add(user);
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
    for (const id of awaited) after.delete(id);
  }

  const executionLevels = levelsWithOldCopies(order, bounds, dependencies);
  const last = executionLevels.length;
  const stepOf = new Map<string, number>();
  executionLevels.forEach((level, index) => {
    for (const logicalId of level) stepOf.set(logicalId, last - 1 - index);
  });

  const slot = new Map<SupersededResourceRecord, number>();
  const lowerOf = new Map<SupersededResourceRecord, number>();
  const atEnd = new Set<SupersededResourceRecord>();
  for (const row of rows) {
    const { before, after } = bounds.get(row)!;
    let upper = last;
    let lower = 0;
    for (const id of after) upper = Math.min(upper, stepOf.get(id)!);
    for (const id of before) lower = Math.max(lower, stepOf.get(id)! + 1);
    lowerOf.set(row, lower);
    // Its handler may need what no record names (its permissions): as early as it can, unless
    // another old copy goes first.
    const early =
      waiting.has(row) &&
      isCustomResourceType(row.state.resourceType) &&
      !rows.some((other) => dependencies.get(other)!.has(row));
    slot.set(row, lower > upper ? last : early ? lower : upper);
    if (lower > upper) atEnd.add(row);
  }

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
