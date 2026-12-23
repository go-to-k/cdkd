import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { PropertyCheckResource } from '../../../provisioning/provider-registry/validate.js';
import {
  TEMPLATE_PREFLIGHT_STEPS,
  type TemplatePreflightCheckId,
  type TemplatePreflightInput,
} from '../../../deployment/deploy-engine/deploy-flow/template-preflight.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import { partitionByCondition, unsettledConditionOf, type ConditionScope } from './refusals.js';
import { displayIdent } from '../../../utils/display-safe.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { describeTypeWithThrottleRetry } from '../../../provisioning/describe-type.js';
import { isAcceptedRouteEntry } from '../../options/provisioning-route.js';

export type PreflightDiffVerdict =
  | { readonly kind: 'blocking' }
  | {
      readonly kind: 'lifted-by-flag';
      readonly flag: string;
      readonly lift?: (resource: PropertyCheckResource) => Partial<TemplatePreflightInput>;
    }
  | { readonly kind: 'not-a-refusal' }
  | { readonly kind: 'previewed-elsewhere'; readonly by: string };

export const PREFLIGHT_DIFF_VERDICTS: Readonly<
  Record<TemplatePreflightCheckId, PreflightDiffVerdict>
> = {
  'resource-types': { kind: 'lifted-by-flag', flag: '--allow-unsupported-types' },
  'undeclared-properties': {
    kind: 'lifted-by-flag',
    flag: '--prefer-sdk-route',
    lift: (resource) => ({
      // Only keys the flag can spell: the CLI refuses any other token.
      allowedUnsupportedProperties: new Set(
        Object.keys(resource.properties ?? {})
          .map((key) => `${resource.resourceType}:${key}`)
          .filter(isAcceptedRouteEntry)
      ),
    }),
  },
  'cfn-ignored-properties': { kind: 'not-a-refusal' },
  'property-shape': { kind: 'blocking' },
  'mutually-exclusive': { kind: 'blocking' },
  'top-level-required': { kind: 'blocking' },
  'nested-required': { kind: 'blocking' },
  'required-alternatives': { kind: 'blocking' },
  'custom-resource-secure-references': { kind: 'blocking' },
  'sdk-unwired': { kind: 'previewed-elsewhere', by: 'findUnroutableDropRefusals' },
  'scalar-types': { kind: 'blocking' },
};

type CheckRun = (
  resources: PropertyCheckResource[],
  input: TemplatePreflightInput
) => void | Promise<void>;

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

/** Checks refuse with a plain `Error`; anything else is not a template refusal. */
async function refusalOf(
  run: CheckRun,
  resources: PropertyCheckResource[],
  input: TemplatePreflightInput
): Promise<string | undefined> {
  try {
    await run(resources, input);
    return undefined;
  } catch (error) {
    return error instanceof Error && Object.getPrototypeOf(error) === Error.prototype
      ? error.message
      : undefined;
  }
}

function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').trim();
}

function unsettledFnIfConditions(
  value: unknown,
  stillUnknown: readonly string[],
  found = new Map<string, boolean | undefined>()
): Map<string, boolean | undefined> {
  if (stillUnknown.length === 0 || typeof value !== 'object' || value === null) return found;
  const fnIf = Array.isArray(value) ? undefined : (value as Record<string, unknown>)['Fn::If'];
  if (Array.isArray(fnIf) && typeof fnIf[0] === 'string' && stillUnknown.includes(fnIf[0])) {
    const removing = isNoValue(fnIf[1]) ? true : isNoValue(fnIf[2]) ? false : undefined;
    if (found.get(fnIf[0]) === undefined) found.set(fnIf[0], removing);
  }
  for (const item of Object.values(value)) unsettledFnIfConditions(item, stillUnknown, found);
  return found;
}

function isNoValue(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)['Ref'] === 'AWS::NoValue'
  );
}

/** Past this many unsettled conditions on one row, only three assignments are tried. */
const MAX_ASSIGNED_CONDITIONS = 6;

async function conditionThatMayLiftIt(
  run: CheckRun,
  resource: PropertyCheckResource,
  input: TemplatePreflightInput,
  unsettled: ReadonlyMap<string, boolean | undefined>
): Promise<string | undefined> {
  const names = [...unsettled.keys()];
  if (names.length === 0) return undefined;
  const assign = (value: (name: string, i: number) => boolean) =>
    Object.fromEntries(names.map((name, i) => [name, value(name, i)]));
  const assignments =
    names.length > MAX_ASSIGNED_CONDITIONS
      ? [assign(() => false), assign(() => true), assign((name) => unsettled.get(name) ?? false)]
      : Array.from({ length: 1 << names.length }, (_, bits) =>
          assign((_name, i) => (bits & (1 << i)) !== 0)
        );
  for (const assignment of assignments) {
    const conditions = { ...input.conditions, ...assignment };
    if ((await refusalOf(run, [resource], { ...input, conditions })) === undefined) {
      return names[0];
    }
  }
  return undefined;
}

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
  scope?: ConditionScope,
  withoutFlags = false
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
  const described = new Map<string, Promise<{ Schema?: string | undefined }>>();
  const input: TemplatePreflightInput = {
    registry,
    conditions,
    allowedUnsupportedProperties: new Set(),
    describeType: (type) => {
      let read = described.get(type);
      if (read === undefined) {
        read = describeTypeWithThrottleRetry(type);
        described.set(type, read);
      }
      return read;
    },
  };
  const blocking: Array<readonly [string, string]> = [];
  const warnings: string[] = [];
  for (const check of previewedChecks()) {
    const verdict = PREFLIGHT_DIFF_VERDICTS[check.id];
    // The dedup key includes the row's condition, so a conditional refusal never hides an
    // unconditional one.
    const seen = new Set<string>();
    for (const resource of resources) {
      const raw = await refusalOf(check.run, [resource], input);
      if (raw === undefined) continue;
      // Mask BEFORE folding line breaks: a value spelled across a break must still match.
      const reason = oneLine(maskForLog(raw));
      const fnIf = await conditionThatMayLiftIt(
        check.run,
        resource,
        input,
        unsettledFnIfConditions(resource.properties, scope?.stillUnknown ?? [])
      );
      const key = injectiveKey(
        unsettledConditionOf(scope, resource.logicalId) ?? '',
        fnIf ?? '',
        reason
      );
      if (seen.has(key)) continue;
      seen.add(key);
      if (fnIf !== undefined) {
        warnings.push(
          `Depending on condition ${displayIdent(fnIf)}, which this diff could not settle: ${reason}`
        );
        continue;
      }
      const lifted =
        verdict.kind === 'lifted-by-flag' &&
        (verdict.lift === undefined
          ? raw.includes(verdict.flag)
          : (await refusalOf(check.run, [resource], { ...input, ...verdict.lift(resource) })) ===
            undefined);
      if (lifted) {
        const conditional = `cdkd deploy refuses this unless ${verdict.flag} lifts it: ${reason}`;
        if (withoutFlags) blocking.push([resource.logicalId, conditional]);
        else warnings.push(conditional);
      } else {
        blocking.push([resource.logicalId, reason]);
      }
    }
  }
  const partitioned = partitionByCondition(blocking, scope);
  return {
    blocking: partitioned.blocking,
    warnings: [...warnings, ...partitioned.warnings],
  };
}
