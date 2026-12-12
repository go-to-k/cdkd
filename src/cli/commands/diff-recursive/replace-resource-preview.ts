import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, StackState } from '../../../types/state.js';
import {
  planReplaceResourceTargets,
  refuseStatefulReplaceResourceTargets,
  renderUnreplacedTarget,
} from '../../../deployment/replace-resource-targets.js';
import { refuseStatefulReplacedReaders } from '../../../deployment/recreate-target-readers.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import {
  type ConditionScope,
  type KeyedRefusal,
  partitionByCondition,
  STATEFUL_REFUSAL_LEAD_IN,
} from './refusals.js';

/**
 * go-to-k/cdkd#7089: `cdkd diff --replace-resource`, the preview of the plan
 * `cdkd deploy --replace-resource` makes (`refuseUnsafePlan`, `plan-checks.ts`).
 * The same `planReplaceResourceTargets` turns each target's UPDATE row into
 * the replacement the deploy plans (its readers were promoted by the diff,
 * which took the targets as forced replacements), and prints the same warning
 * for a target it does not replace.
 *
 * Returns the deploy's plan refusals of a target as `blocking` reasons (exit
 * 3: the deploy refuses to start), as the diff previews the deploy's other
 * plan refusals. The stateful refusals are lifted by
 * `--force-stateful-recreation`, which `cdkd diff` does not take, so they are
 * WARNINGS: a stack always deployed with that flag would otherwise exit 3 on
 * every diff (the reason `findUnwrittenCreateOnlyRefusals` warns).
 *
 * Each target is judged on its own, so every refused target is named (the
 * deploy stops at the first), and each refusal goes through
 * `partitionByCondition` (go-to-k/cdkd#8152): a target on a condition this
 * diff could not settle is pruned by the deploy when it is false (a DELETE,
 * which the deploy only warns it does not replace), so its refusal is a
 * hedged warning and the plan goes on without it.
 *
 * Mutates `changes` in place, as the deploy's plan does, and only when no
 * target blocks.
 */
export async function previewReplaceResourceTargets(input: {
  changes: Map<string, ResourceChange>;
  targetIds: ReadonlySet<string> | undefined;
  stackName: string;
  state: StackState;
  template: CloudFormationTemplate;
  /** The condition verdicts this diff knows; an unknown one reads both `Fn::If` arms. */
  conditions: Readonly<Record<string, boolean>>;
  /** Where each target's `Condition` is read, and whether this diff settled it. */
  scope: ConditionScope;
  warn: (message: string) => void;
}): Promise<{ blocking: string[]; hedged: string[] }> {
  if (input.targetIds === undefined || input.targetIds.size === 0)
    return { blocking: [], hedged: [] };
  const copy = () => new Map([...input.changes].map(([id, change]) => [id, { ...change }]));
  const refused: KeyedRefusal[] = [];
  for (const id of input.targetIds) {
    try {
      planReplaceResourceTargets(copy(), new Set([id]));
    } catch (error) {
      if (!(error instanceof CdkdError && error.code === 'REPLACE_RESOURCE_REFUSED')) throw error;
      refused.push([id, error.message]);
    }
  }
  const { blocking, warnings } = partitionByCondition(refused, input.scope);
  for (const warning of warnings) input.warn(warning);
  // A blocking target leaves every target unplanned, as the deploy shows no plan then.
  if (blocking.length > 0) return { blocking, hedged: [] };
  const hedged = refused.map(([id]) => id!);
  // Planned on a copy: a throw must not leave an earlier target shown replaced.
  const draft = copy();
  const plan = planReplaceResourceTargets(
    draft,
    new Set([...input.targetIds].filter((id) => !hedged.includes(id)))
  );
  const replaced = plan.replaced;
  for (const id of replaced) input.changes.set(id, draft.get(id)!);
  for (const target of plan.unreplaced) input.warn(renderUnreplacedTarget(input.stackName, target));
  const stateful = async (check: () => void | Promise<void>): Promise<void> => {
    try {
      await check();
    } catch (error) {
      if (!(error instanceof CdkdError && error.code === 'STATEFUL_REPLACE_BLOCKED')) throw error;
      input.warn(`${STATEFUL_REFUSAL_LEAD_IN}\n${error.message}`);
    }
  };
  await stateful(() =>
    refuseStatefulReplaceResourceTargets({
      targetIds: replaced,
      state: input.state,
      template: input.template,
      forceStatefulRecreation: false,
      // `cdkd diff` takes no `--replace` (go-to-k/cdkd#8125).
      replace: false,
    })
  );
  await stateful(() =>
    refuseStatefulReplacedReaders({
      template: input.template,
      state: input.state,
      targetIds: replaced,
      conditions: input.conditions,
      forceStatefulRecreation: false,
      targetFlag: '--replace-resource',
    })
  );
  return { blocking: [], hedged };
}

/**
 * The diff, `settle` (the deploy's next step on the rows), then the plan
 * above. The diff promotes each target's readers as a planned replacement's
 * (`forcedReplacements`), as the deploy's does. When a target is refused the
 * deploy shows no plan at all, so the rows are diffed again UNSEEDED: no
 * reader is left shown as a replacement the deploy never plans. The verdict
 * itself is the seeded diff's, as the deploy's is. When a target is only
 * HEDGED (refused on a condition this diff could not settle, go-to-k/cdkd#8152)
 * the rows are diffed again seeded with the other targets, so none of its
 * readers is shown replaced. A second pass prints no warning: the first
 * printed each already.
 */
export async function previewReplaceResourcePlan<T>(
  input: Omit<Parameters<typeof previewReplaceResourceTargets>[0], 'changes'> & {
    diff: (
      forcedReplacements: ReadonlySet<string> | undefined,
      quiet?: boolean
    ) => Promise<Map<string, ResourceChange>>;
    settle: (changes: Map<string, ResourceChange>) => Promise<T>;
  }
): Promise<{ changes: Map<string, ResourceChange>; settled: T; blocking: string[] }> {
  const { diff, settle, ...plan } = input;
  const changes = await diff(plan.targetIds);
  const settled = await settle(changes);
  const { blocking, hedged } = await previewReplaceResourceTargets({ ...plan, changes });
  if (plan.targetIds === undefined || (blocking.length === 0 && hedged.length === 0)) {
    return { changes, settled, blocking };
  }
  if (blocking.length > 0) {
    const unseeded = await diff(undefined, true);
    return { changes: unseeded, settled: await settle(unseeded), blocking };
  }
  const kept = new Set([...plan.targetIds].filter((id) => !hedged.includes(id)));
  const reseeded = await diff(kept.size > 0 ? kept : undefined, true);
  const reSettled = await settle(reseeded);
  const again = await previewReplaceResourceTargets({
    ...plan,
    targetIds: kept,
    changes: reseeded,
    warn: () => undefined,
  });
  if (again.blocking.length === 0) return { changes: reseeded, settled: reSettled, blocking: [] };
  const unseeded = await diff(undefined, true);
  return { changes: unseeded, settled: await settle(unseeded), blocking: again.blocking };
}

/** `calculator` with its warnings dropped, for a pass repeating one already printed. */
export function withoutWarnings<C extends { logger: ConsoleLogger }>(calculator: C): C {
  const logger = Object.create(calculator.logger, {
    warn: { value: () => undefined },
  }) as ConsoleLogger;
  return Object.create(calculator, { logger: { value: logger } }) as C;
}
