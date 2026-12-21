import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { PropertyCheckResource } from '../../../provisioning/provider-registry/validate.js';
import {
  TEMPLATE_PREFLIGHT_STEPS,
  type TemplatePreflightCheckId,
  type TemplatePreflightInput,
} from '../../../deployment/deploy-engine/deploy-flow/template-preflight.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import { partitionByCondition, type ConditionScope } from './refusals.js';

/** How `cdkd diff` previews one check of the deploy's template pre-flight. */
export type PreflightDiffVerdict =
  /** No flag lifts it: exit 3. */
  | { readonly kind: 'blocking' }
  /**
   * A deploy-only flag the diff does not take may lift it: a warning when
   * the refusal names that flag, else blocking.
   */
  | { readonly kind: 'lifted-by-flag'; readonly flag: string }
  /** It refuses nothing. */
  | { readonly kind: 'not-a-refusal' }
  /** Previewed by the named function, with its own wording. */
  | { readonly kind: 'previewed-elsewhere'; readonly by: string };

/**
 * Every check of the deploy's template pre-flight (`TEMPLATE_PREFLIGHT_STEPS`
 * and the property checks it runs), with how the diff previews it
 * (go-to-k/cdkd#8796). Keyed by the check ids, so a check added to the deploy
 * does not compile until it is classified here.
 */
export const PREFLIGHT_DIFF_VERDICTS: Readonly<
  Record<TemplatePreflightCheckId, PreflightDiffVerdict>
> = {
  'resource-types': { kind: 'lifted-by-flag', flag: '--allow-unsupported-types' },
  'undeclared-properties': { kind: 'lifted-by-flag', flag: '--prefer-sdk-route' },
  'cfn-ignored-properties': { kind: 'not-a-refusal' },
  'property-shape': { kind: 'blocking' },
  'mutually-exclusive': { kind: 'blocking' },
  // The diff's own wording since #8100, condition-partitioned the same way.
  'top-level-required': { kind: 'previewed-elsewhere', by: 'topLevelRequiredRefusals' },
  'nested-required': { kind: 'blocking' },
  'required-alternatives': { kind: 'blocking' },
  'custom-resource-secure-references': { kind: 'blocking' },
  // `--prefer-sdk-route` lifts it; the diff warns (#3028, `findUnroutableDropRefusals`).
  'sdk-unwired': { kind: 'previewed-elsewhere', by: 'findUnroutableDropRefusals' },
  'scalar-types': { kind: 'blocking' },
};

type CheckRun = (
  resources: PropertyCheckResource[],
  input: TemplatePreflightInput
) => void | Promise<void>;

/** Each check the diff runs itself, in the deploy's order. */
function previewedChecks(): Array<{ id: TemplatePreflightCheckId; run: CheckRun }> {
  const checks: Array<{ id: TemplatePreflightCheckId; run: CheckRun }> = [];
  for (const step of TEMPLATE_PREFLIGHT_STEPS) {
    if ('parts' in step) {
      for (const part of step.parts) {
        checks.push({
          id: part.id,
          run: (resources, input) => part.run(input.registry, resources, input.conditions),
        });
      }
    } else {
      checks.push({ id: step.id, run: step.run });
    }
  }
  return checks.filter((check) => {
    const kind = PREFLIGHT_DIFF_VERDICTS[check.id].kind;
    return kind === 'blocking' || kind === 'lifted-by-flag';
  });
}

/** The refusal text a check throws, or `undefined` when it passes. */
async function refusalOf(
  run: CheckRun,
  resources: PropertyCheckResource[],
  input: TemplatePreflightInput
): Promise<string | undefined> {
  try {
    await run(resources, input);
    return undefined;
  } catch (error) {
    // One line: the checks list their resources on lines of their own.
    return (error instanceof Error ? error.message : String(error))
      .replace(/\s*\n\s*/g, ' ')
      .trim();
  }
}

/**
 * `cdkd deploy`'s template pre-flight (go-to-k/cdkd#8796), previewed through
 * the SAME checks over the same resources the deploy reads (every template
 * resource but `AWS::CDK::Metadata`, unchanged ones included), so the diff
 * exits 3 wherever the deploy refuses before changing anything. A check runs
 * over every resource at once; only a refusing one runs again per resource,
 * to tell each row's `Condition` apart. A row whose condition this diff could
 * not settle is a warning, as for every other refusal preview.
 */
export async function previewTemplatePreflightRefusals(
  template: CloudFormationTemplate,
  stateResources: Readonly<
    Record<
      string,
      {
        provisionedBy?: 'sdk' | 'cc-api' | undefined;
        properties?: Record<string, unknown> | undefined;
      }
    >
  >,
  registry: ProviderRegistry,
  conditions: Readonly<Record<string, boolean>> | undefined,
  maskForLog: MaskerFn,
  scope?: ConditionScope
): Promise<{ blocking: string[]; warnings: string[] }> {
  const resources: PropertyCheckResource[] = Object.entries(template.Resources ?? {})
    .filter(([, r]) => r.Type !== 'AWS::CDK::Metadata')
    .map(([logicalId, r]) => ({
      logicalId,
      resourceType: r.Type,
      properties: r.Properties,
      provisionedBy: Object.hasOwn(stateResources, logicalId)
        ? stateResources[logicalId]?.provisionedBy
        : undefined,
      previousProperties: Object.hasOwn(stateResources, logicalId)
        ? stateResources[logicalId]?.properties
        : undefined,
    }));
  const input: TemplatePreflightInput = {
    registry,
    conditions,
    allowedUnsupportedProperties: new Set(),
  };
  const blocking: Array<readonly [string, string]> = [];
  const warnings: string[] = [];
  for (const check of previewedChecks()) {
    if ((await refusalOf(check.run, resources, input)) === undefined) continue;
    const verdict = PREFLIGHT_DIFF_VERDICTS[check.id];
    const seen = new Set<string>();
    for (const resource of resources) {
      const reason = await refusalOf(check.run, [resource], input);
      if (reason === undefined || seen.has(reason)) continue;
      seen.add(reason);
      const masked = maskForLog(reason);
      if (verdict.kind === 'lifted-by-flag' && reason.includes(verdict.flag)) {
        warnings.push(`cdkd deploy refuses this unless ${verdict.flag} lifts it: ${masked}`);
      } else {
        blocking.push([resource.logicalId, masked]);
      }
    }
    // A refusal no single resource raises alone still stops the deploy.
    if (seen.size === 0) {
      const reason = (await refusalOf(check.run, resources, input)) ?? '';
      blocking.push(['', maskForLog(reason)]);
    }
  }
  const partitioned = partitionByCondition(blocking, scope);
  return {
    blocking: partitioned.blocking,
    warnings: [...warnings, ...partitioned.warnings],
  };
}
