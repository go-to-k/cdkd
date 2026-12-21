import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import { displayIdent } from '../../../utils/display-safe.js';
import { previewTemplatePreflightRefusals } from './preflight-refusals.js';
import {
  type ConditionScope,
  previewTypeAndServiceTokenRefusals,
  previewUpdatePolicyRefusals,
} from './refusals.js';
import type { ComputeStackDiffOptions, NodePreflight } from './types.js';

/**
 * One node's previews of the refusals `cdkd deploy` raises before changing
 * anything, each through the SAME finders the deploy refuses on: its plan
 * refusals (`refusals.ts`, #8100), `--update-policy`'s (#6437) and its
 * template pre-flight (`preflight-refusals.ts`, #8796).
 */
export async function previewNodeRefusals(args: {
  changes: Map<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  stackHasInstanceId: boolean;
  template: CloudFormationTemplate;
  /** The condition verdicts this diff knows; an unknown one is absent. */
  knownConditions: Record<string, boolean> | undefined;
  maskForLog: MaskerFn;
  scope: ConditionScope;
  options: Pick<ComputeStackDiffOptions, 'createRouteOf' | 'preflight' | 'ssmNameHeal'>;
}): Promise<{ blocking: string[]; warnings: string[] }> {
  const { changes, stateResources, maskForLog, scope, options } = args;
  const plan = previewTypeAndServiceTokenRefusals(
    changes,
    stateResources,
    maskForLog,
    options.createRouteOf,
    scope
  );
  const updatePolicy = previewUpdatePolicyRefusals(
    changes,
    stateResources,
    args.stackHasInstanceId,
    options.createRouteOf,
    scope
  );
  const blocking = [...plan.blocking, ...updatePolicy.blocking];
  const warnings = [...plan.warnings, ...updatePolicy.warnings];
  // The pre-flight runs only where the deploy runs this node's engine:
  // `ssmNameHeal` is `'pending'` exactly under a nested-stack row the deploy
  // leaves alone (`childRowRunsEngine`).
  if (options.preflight === undefined || options.ssmNameHeal === 'pending') {
    return { blocking, warnings };
  }
  const { registry, inStackRegion = (run) => run() } = options.preflight;
  const preflight = await inStackRegion(() =>
    previewTemplatePreflightRefusals(
      args.template,
      stateResources,
      registry,
      args.knownConditions,
      maskForLog,
      scope
    )
  );
  // Under an ancestor row whose condition this diff could not settle, the
  // deploy may prune the row and never run this node.
  const under = options.preflight.underCondition;
  return under === undefined
    ? {
        blocking: [...blocking, ...preflight.blocking],
        warnings: [...warnings, ...preflight.warnings],
      }
    : {
        blocking,
        warnings: [
          ...warnings,
          ...preflight.blocking.map(
            (reason) => `If condition ${displayIdent(under)} holds on deploy: ${reason}`
          ),
          ...preflight.warnings,
        ],
      };
}

/** Whether the deploy runs a nested child's engine for its parent's `row`. */
export function childRowRunsEngine(row: ResourceChange | undefined): boolean {
  if (row?.changeType === 'CREATE') return true;
  if (row?.changeType === 'UPDATE' && row.nestedChildHeal === true) return true;
  if (row?.changeType === 'UPDATE' && row.nestedStackTagsChanged === true) return true;
  return row?.changeType === 'UPDATE' && (row.propertyChanges?.length ?? 0) > 0;
}

/**
 * A nested-stack row's child's pre-flight: the row's `Condition` when this
 * diff could not settle it, unless an ancestor row already carries one.
 */
export function childPreflight(
  preflight: NodePreflight,
  template: CloudFormationTemplate,
  logicalId: string,
  knownConditions: Readonly<Record<string, boolean>> | undefined
): NodePreflight {
  if (preflight.underCondition !== undefined) return preflight;
  const condition = template.Resources?.[logicalId]?.Condition;
  return typeof condition === 'string' &&
    (knownConditions === undefined || !Object.hasOwn(knownConditions, condition))
    ? { ...preflight, underCondition: condition }
    : preflight;
}
