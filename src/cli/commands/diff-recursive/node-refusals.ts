import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import { displayIdent } from '../../../utils/display-safe.js';
import { DagBuilder } from '../../../analyzer/dag-builder.js';
import { DependencyError } from '../../../utils/error-handler.js';
import { previewTemplatePreflightRefusals } from './preflight-refusals.js';
import {
  type ConditionScope,
  unsettledConditionOf,
  previewLiveHeldRemovals,
  previewTypeAndServiceTokenRefusals,
  previewUpdatePolicyRefusals,
  partitionByCondition,
} from './refusals.js';
import {
  type ParameterSpellings,
  numberRespellingReplacements,
} from '../../../deployment/number-respelling-refusal.js';
import { CloudControlProvider } from '../../../provisioning/cloud-control-provider.js';
import type { CcModelReader } from '../../../provisioning/cc-live-held-removals.js';
import type { ComputeStackDiffOptions, NodePreflight } from './types.js';

/** `ssmNameHeal: 'pending'` means the deploy runs no engine for this node. */
export function deployRunsPreflight(
  options: Pick<ComputeStackDiffOptions, 'preflight' | 'ssmNameHeal'>
): boolean {
  return options.preflight !== undefined && options.ssmNameHeal !== 'pending';
}

export function underNodeCondition(
  reasons: readonly string[],
  preflight: NodePreflight | undefined
): { blocking: string[]; warnings: string[] } {
  const under = preflight?.underCondition;
  return under === undefined
    ? { blocking: [...reasons], warnings: [] }
    : {
        blocking: [],
        warnings: reasons.map(
          (reason) => `If condition ${displayIdent(under)} holds on deploy: ${reason}`
        ),
      };
}

function cycleRefusal(template: CloudFormationTemplate, updatePolicy: boolean): string | undefined {
  try {
    new DagBuilder({
      relaxCdkVpcDefensiveDeps: true,
      quiet: true,
      ...(updatePolicy && { updatePolicyReferences: true }),
    }).buildGraph(template);
    return undefined;
  } catch (error) {
    if (error instanceof DependencyError) return error.message;
    throw error;
  }
}

export function previewCycleRefusal(
  template: CloudFormationTemplate,
  scope: ConditionScope,
  updatePolicy: boolean
): { blocking: string[]; warnings: string[] } {
  const reason = cycleRefusal(template, updatePolicy);
  if (reason === undefined) return { blocking: [], warnings: [] };
  const settled = {
    ...template,
    Resources: Object.fromEntries(
      Object.entries(template.Resources ?? {}).filter(
        ([logicalId]) => unsettledConditionOf(scope, logicalId) === undefined
      )
    ),
  };
  const certain = cycleRefusal(settled, updatePolicy);
  return certain !== undefined
    ? { blocking: [certain], warnings: [] }
    : {
        blocking: [],
        warnings: [`Depending on a condition this diff could not settle: ${reason}`],
      };
}

export async function previewNodeRefusals(args: {
  changes: Map<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  stackHasInstanceId: boolean;
  template: CloudFormationTemplate;
  knownConditions: Record<string, boolean> | undefined;
  maskForLog: MaskerFn;
  scope: ConditionScope;
  options: Pick<
    ComputeStackDiffOptions,
    'createRouteOf' | 'preflight' | 'ssmNameHeal' | 'updatePolicy' | 'replaceResources'
  >;
  numberSpellings?: ParameterSpellings | undefined;
}): Promise<{ blocking: string[]; warnings: string[]; notes: string[] }> {
  const { changes, stateResources, maskForLog, scope, options } = args;
  const { createRouteOf, preflight: node } = options;
  // Built in the stack's region: a provider keeps the client it was constructed with.
  const readModel: CcModelReader = (resourceType, physicalId, log) =>
    (node?.inStackRegion ?? ((run) => run()))(() =>
      new CloudControlProvider().readCcResourceModel(resourceType, physicalId, log)
    );
  const liveHeld =
    createRouteOf === undefined || node === undefined
      ? undefined
      : await previewLiveHeldRemovals(changes, stateResources, createRouteOf, readModel);
  const plan = previewTypeAndServiceTokenRefusals(
    changes,
    stateResources,
    maskForLog,
    options.createRouteOf,
    scope,
    liveHeld
  );
  const updatePolicy = previewUpdatePolicyRefusals(
    changes,
    stateResources,
    args.stackHasInstanceId,
    options.createRouteOf,
    scope
  );
  const respelling = partitionByCondition(
    numberRespellingReplacements(
      changes,
      args.numberSpellings,
      options.replaceResources,
      args.template
    ),
    scope
  );
  const blocking = [...plan.blocking, ...updatePolicy.blocking, ...respelling.blocking];
  const warnings = [...plan.warnings, ...updatePolicy.warnings, ...respelling.warnings];
  const notes = plan.notes ?? [];
  if (options.preflight === undefined || !deployRunsPreflight(options)) {
    return { blocking, warnings, notes };
  }
  const { registry, inStackRegion = (run) => run() } = options.preflight;
  const preflight = await inStackRegion(() =>
    previewTemplatePreflightRefusals(
      args.template,
      stateResources,
      registry,
      args.knownConditions,
      maskForLog,
      scope,
      options.preflight?.withoutFlags
    )
  );
  const cycle = previewCycleRefusal(args.template, scope, options.updatePolicy === true);
  const gated = underNodeCondition([...preflight.blocking, ...cycle.blocking], options.preflight);
  return {
    blocking: [...blocking, ...gated.blocking],
    warnings: [...warnings, ...gated.warnings, ...preflight.warnings, ...cycle.warnings],
    notes,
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
