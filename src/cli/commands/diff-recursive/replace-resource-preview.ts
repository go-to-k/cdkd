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
 * Stateful refusals are only warnings: `cdkd diff` has no `--force-stateful-recreation` to lift
 * them.
 */
export async function previewReplaceResourceTargets(input: {
  changes: Map<string, ResourceChange>;
  targetIds: ReadonlySet<string> | undefined;
  stackName: string;
  state: StackState;
  template: CloudFormationTemplate;
  conditions: Readonly<Record<string, boolean>>;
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
  if (blocking.length > 0) return { blocking, hedged: [] };
  const hedged = refused.map(([id]) => id!);
  // Plan on a copy: a throw must not leave an earlier target shown replaced.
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

export function withoutWarnings<C extends { logger: ConsoleLogger }>(calculator: C): C {
  const logger = Object.create(calculator.logger, {
    warn: { value: () => undefined },
  }) as ConsoleLogger;
  return Object.create(calculator, { logger: { value: logger } }) as C;
}
