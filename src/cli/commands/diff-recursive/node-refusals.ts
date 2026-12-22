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

export async function previewNodeRefusals(args: {
  changes: Map<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  stackHasInstanceId: boolean;
  template: CloudFormationTemplate;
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
  // ssmNameHeal 'pending' means the deploy runs no engine for this node, so skip the pre-flight.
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

export function childRowRunsEngine(row: ResourceChange | undefined): boolean {
  if (row?.changeType === 'CREATE') return true;
  if (row?.changeType === 'UPDATE' && row.nestedChildHeal === true) return true;
  if (row?.changeType === 'UPDATE' && row.nestedStackTagsChanged === true) return true;
  return row?.changeType === 'UPDATE' && (row.propertyChanges?.length ?? 0) > 0;
}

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
