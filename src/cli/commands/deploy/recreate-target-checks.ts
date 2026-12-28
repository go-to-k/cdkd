import {
  NESTED_STACK_RESOURCE_TYPE,
  renderConflictingRecreateDirections,
  renderUnknownRecreateTargets,
} from '../../../deployment/recreate-targets.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { DeployCommandOptions } from './types.js';

type RecreateOptions = Pick<DeployCommandOptions, 'recreateViaCcApi' | 'recreateViaSdkProvider'>;

interface TargetStack {
  stackName: string;
  template: { Resources?: Record<string, { Type?: unknown }> };
}

/** Refuses, before any stack changes, what no single stack of the run can judge. */
export function checkRecreateTargetOptions<S extends TargetStack>(
  options: RecreateOptions,
  targetStacks: readonly S[],
  isRequested: (stack: S) => boolean
): void {
  const viaCcApi = new Set(options.recreateViaCcApi ?? []);
  const viaSdkProvider = new Set(options.recreateViaSdkProvider ?? []);
  const ids = [...new Set([...viaCcApi, ...viaSdkProvider])];
  if (ids.length === 0) return;

  const problems: string[] = [];
  const declaringStacks = (id: string): S[] =>
    targetStacks.filter((stack) => Object.hasOwn(stack.template.Resources ?? {}, id));
  const unknown = ids.filter((id) => declaringStacks(id).length === 0);
  if (unknown.length > 0) {
    const nested = targetStacks.flatMap((stack) =>
      Object.entries(stack.template.Resources ?? {})
        .filter(([, resource]) => resource?.Type === NESTED_STACK_RESOURCE_TYPE)
        .map(([id]) => id)
    );
    problems.push(
      renderUnknownRecreateTargets(unknown, [...new Set(nested)]) +
        safeMsg`\n  Stacks in this run: ${targetStacks.map((stack) => stack.stackName).join(', ')}`
    );
  }
  // CDK gives same-named constructs of two stacks one id, so naming it for one stack says nothing
  // about a dependency cdkd added.
  const shared = ids.flatMap((id) => {
    const declaring = declaringStacks(id);
    return declaring.length > 1 && !declaring.every(isRequested)
      ? [
          safeMsg`  - ${id}: declared by ${declaring
            .map(
              (stack) => stack.stackName + (isRequested(stack) ? '' : ' (added as a dependency)')
            )
            .join(', ')}`,
        ]
      : [];
  });
  if (shared.length > 0) {
    problems.push(
      `--recreate-via-cc-api / --recreate-via-sdk-provider named ${shared.length} logical ` +
        `id(s) that a stack you did not name declares too:\n${shared.join('\n')}\n` +
        `  Fix: pass -e / --exclusively to deploy only the stacks you name, or name every stack ` +
        `to recreate the resource in.`
    );
  }
  const conflicting = ids.filter((id) => viaCcApi.has(id) && viaSdkProvider.has(id));
  if (conflicting.length > 0) problems.push(renderConflictingRecreateDirections(conflicting));

  if (problems.length > 0) {
    throw new CdkdError(problems.join('\n\n'), 'RECREATE_TARGETS_INVALID');
  }
}

/** The ids this stack recreates: another stack of the run owns the rest. */
export function recreateTargetsForStack(
  options: RecreateOptions,
  template: { Resources?: Record<string, unknown> }
): { viaCcApi: string[]; viaSdkProvider: string[] } {
  const own = (ids: readonly string[] | undefined): string[] =>
    (ids ?? []).filter((id) => Object.hasOwn(template.Resources ?? {}, id));
  return {
    viaCcApi: own(options.recreateViaCcApi),
    viaSdkProvider: own(options.recreateViaSdkProvider),
  };
}
