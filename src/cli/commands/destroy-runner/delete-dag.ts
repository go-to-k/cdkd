import type { DagBuilder } from '../../../analyzer/dag-builder.js';
import { DagExecutor } from '../../../deployment/dag-executor.js';
import type { SupersededResourceRecord } from '../../../types/state.js';

/** The floor matches deploy's `--concurrency` default. */
export const DESTROY_DELETE_CONCURRENCY_FLOOR = 20;

export function destroyDeleteConcurrency(executionLevels: readonly (readonly string[])[]): number {
  let widest = 0;
  for (const level of executionLevels) widest = Math.max(widest, level.length);
  return Math.max(DESTROY_DELETE_CONCURRENCY_FLOOR, widest);
}

type DeleteNode =
  | { kind: 'resource'; logicalId: string }
  | { kind: 'superseded'; entry: SupersededResourceRecord };

export async function runDeletesInDependencyOrder(args: {
  dagBuilder: DagBuilder;
  graph: ReturnType<DagBuilder['buildGraph']>;
  executionLevels: readonly (readonly string[])[];
  supersededSlots: readonly (readonly SupersededResourceRecord[])[];
  deleteResource: (logicalId: string) => Promise<void>;
  deleteSupersededRow: (entry: SupersededResourceRecord) => Promise<void>;
  interrupted: () => boolean;
}): Promise<void> {
  const { dagBuilder, graph, executionLevels, supersededSlots } = args;
  const last = executionLevels.length;
  const executor = new DagExecutor<DeleteNode>();

  const resourcesByStep: string[][] = [];
  executionLevels.forEach((level, index) => {
    resourcesByStep[last - 1 - index] = [...level];
  });
  const deps = new Map<string, Set<string>>();
  for (const level of executionLevels) {
    for (const logicalId of level) {
      deps.set(logicalId, new Set(dagBuilder.getDirectDependents(graph, logicalId)));
    }
  }

  // A superseded row's node id must never equal a logical id.
  let rowCount = 0;
  const rowId = (): string => {
    let id: string;
    do id = `\u0000superseded#${rowCount++}`;
    while (deps.has(id));
    return id;
  };
  const earlier: string[] = [];
  let previous: string | undefined;
  for (let step = 0; step < last; step++) {
    let first = true;
    for (const entry of supersededSlots[step] ?? []) {
      const id = rowId();
      executor.add({
        id,
        dependencies: new Set(first ? earlier : [previous!]),
        state: 'pending',
        data: { kind: 'superseded', entry },
      });
      previous = id;
      first = false;
    }
    const level = resourcesByStep[step] ?? [];
    if (previous !== undefined) {
      for (const logicalId of level) deps.get(logicalId)!.add(previous);
    }
    earlier.push(...level);
  }
  for (const [logicalId, dependencies] of deps) {
    executor.add({
      id: logicalId,
      dependencies,
      state: 'pending',
      data: { kind: 'resource', logicalId },
    });
  }

  await executor.execute(
    destroyDeleteConcurrency(executionLevels),
    (node) =>
      node.data.kind === 'resource'
        ? args.deleteResource(node.data.logicalId)
        : args.deleteSupersededRow(node.data.entry),
    args.interrupted,
    { continueAfterFailure: true }
  );
}
