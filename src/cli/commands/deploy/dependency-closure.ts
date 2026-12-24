import { inferCrossStackDepsByStack } from '../../../analyzer/cross-stack-deps.js';
import type { CrossStackScanStack } from '../../../analyzer/cross-stack-deps.js';
import { stacksForDependency } from '../../stack-matcher.js';
import type { StackLike } from '../../stack-matcher.js';

export type ClosureStack = CrossStackScanStack &
  StackLike & {
    region?: string | undefined;
    stagePath?: string | undefined;
    dependencyNames: readonly string[];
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
      for (const depName of stack.dependencyNames) {
        for (const dep of stacksForDependency(depName, stack, allStacks)) deps.add(dep);
      }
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

export function withDependencyStacks<T extends ClosureStack>(
  selected: readonly T[],
  allStacks: readonly T[]
): T[] {
  return dependencyWalker(allStacks)(selected);
}
