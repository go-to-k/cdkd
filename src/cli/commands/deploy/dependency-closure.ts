import {
  importedExportNames,
  inferCrossStackDepsByStack,
} from '../../../analyzer/cross-stack-deps.js';
import { inRunConsumersOf, type InRunConsumers } from '../../../deployment/in-run-consumers.js';
import type { CrossStackScanStack } from '../../../analyzer/cross-stack-deps.js';
import { declaredDependencies } from '../../stack-matcher.js';
import type { StackLike } from '../../stack-matcher.js';

export type ClosureStack = CrossStackScanStack &
  StackLike & {
    region?: string | undefined;
    stagePath?: string | undefined;
    artifactId: string;
    dependencyIds: readonly string[];
  };

/** Called once per dependency. Answering `false` leaves it out, with whatever only it needs. */
type OnDependency<T> = (dependency: T, requiredBy: T) => boolean | void;

/** Strong edges only: Fn::GetStackOutput is weak and never pulls an unselected producer in. */
export function dependencyWalker<T extends ClosureStack>(
  allStacks: readonly T[]
): (selected: readonly T[], onAdd?: OnDependency<T>) => T[] {
  const inferred = inferCrossStackDepsByStack(allStacks, { kinds: ['ImportValue'] });
  const inApp = new Set(allStacks);
  return (selected, onAdd) => {
    const out = [...selected];
    const visited = new Set(selected);
    const add = (stack: T): void => {
      const deps = new Set<T>();
      for (const dep of declaredDependencies(stack, allStacks)) deps.add(dep);
      for (const producer of inferred.get(stack) ?? []) {
        if (producer !== stack && inApp.has(producer)) deps.add(producer);
      }
      for (const dep of deps) {
        if (visited.has(dep)) continue;
        visited.add(dep);
        if (onAdd?.(dep, stack) === false) continue;
        out.push(dep);
        add(dep);
      }
    };
    for (const stack of selected) add(stack);
    return out;
  };
}

/** The edges `dependenciesInPool` walks. */
export function followedByRun<T>(
  pool: readonly T[],
  leftOut: ReadonlySet<T>
): (from: T, to: T) => boolean {
  const inPool = new Set(pool);
  return (from, to) => !inPool.has(from) || inPool.has(to) || leftOut.has(to);
}

/**
 * The stacks of `pool` that `stack` runs after. A left-out stack is not waited on, but what it
 * depends on is, through any number of stacks outside the pool.
 */
export function dependenciesInPool<T extends ClosureStack>(
  stack: T,
  inferred: ReadonlyMap<T, ReadonlySet<T>>,
  pool: readonly T[],
  allStacks: readonly T[],
  leftOut: ReadonlySet<T>
): Set<T> {
  const inPool = new Set(pool);
  const visited = new Set([stack]);
  const found = new Set<T>();
  const visit = (from: T): void => {
    const declared = declaredDependencies(from, leftOut.size > 0 ? [...pool, ...allStacks] : pool);
    for (const dep of [...declared, ...(inferred.get(from) ?? [])]) {
      if (visited.has(dep)) continue;
      if (!inPool.has(dep) && from === stack && !leftOut.has(dep)) continue;
      visited.add(dep);
      if (inPool.has(dep)) found.add(dep);
      else visit(dep);
    }
  };
  visit(stack);
  return found;
}

/**
 * The stacks whose old copies wait for `stack` to deploy. Only a nested stack's own template names
 * what it imports, so every stack its root runs after counts.
 */
export function importedFromInRun<T extends ClosureStack & { nestedTemplates?: unknown }>(
  stack: T,
  inferred: ReadonlyMap<T, ReadonlySet<T>>,
  runsAfter: (stack: T) => Iterable<T>
): Set<T> {
  if (stack.nestedTemplates === undefined) return new Set(inferred.get(stack) ?? []);
  const found = new Set<T>();
  const pending = [stack];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const dep of runsAfter(next)) {
      if (dep === stack || found.has(dep)) continue;
      found.add(dep);
      pending.push(dep);
    }
  }
  return found;
}

export function withDependencyStacks<T extends ClosureStack>(
  selected: readonly T[],
  allStacks: readonly T[]
): T[] {
  return dependencyWalker(allStacks)(selected);
}

/** Each producer's view of the run, ordered by the same edges the deploy's work graph waits on. */
export function deployRunConsumers<T extends ClosureStack & { nestedTemplates?: unknown }>(args: {
  targetStacks: readonly T[];
  allStacks: readonly T[];
  inferred: ReadonlyMap<T, ReadonlySet<T>>;
  leftOut: ReadonlySet<T>;
  keyOf: (stack: T) => string;
}): (producer: T) => InRunConsumers {
  const { targetStacks, allStacks, inferred, leftOut, keyOf } = args;
  return inRunConsumersOf(targetStacks, {
    keyOf,
    dependenciesOf: (s) => dependenciesInPool(s, inferred, targetStacks, allStacks, leftOut),
    // A nested child's imports are not in this template.
    importsOf: (s) => (s.nestedTemplates === undefined ? importedExportNames(s) : undefined),
  });
}
