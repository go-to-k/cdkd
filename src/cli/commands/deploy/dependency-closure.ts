import { inferCrossStackDepsByStack } from '../../../analyzer/cross-stack-deps.js';
import type { CrossStackScanStack } from '../../../analyzer/cross-stack-deps.js';
import { stacksForDependency } from '../../stack-matcher.js';
import type { StackLike } from '../../stack-matcher.js';

type ClosureStack = CrossStackScanStack &
  StackLike & {
    region?: string | undefined;
    stagePath?: string | undefined;
    dependencyNames: readonly string[];
  };

/** Strong edges only: Fn::GetStackOutput is weak and never pulls an unselected producer in. */
export function withDependencyStacks<T extends ClosureStack>(
  selected: readonly T[],
  allStacks: readonly T[],
  onAdd?: (dependency: T, requiredBy: T) => void
): T[] {
  const inferred = inferCrossStackDepsByStack(allStacks, { kinds: ['ImportValue'] });
  const inApp = new Set(allStacks);
  const out = [...selected];
  const included = new Set(selected);
  const add = (stack: T): void => {
    const deps = new Set<T>();
    for (const depName of stack.dependencyNames) {
      for (const dep of stacksForDependency(depName, stack, allStacks)) deps.add(dep);
    }
    for (const producer of inferred.get(stack) ?? []) {
      if (producer !== stack && inApp.has(producer)) deps.add(producer);
    }
    for (const dep of deps) {
      if (included.has(dep)) continue;
      included.add(dep);
      out.push(dep);
      onAdd?.(dep, stack);
      add(dep);
    }
  };
  for (const stack of selected) add(stack);
  return out;
}
