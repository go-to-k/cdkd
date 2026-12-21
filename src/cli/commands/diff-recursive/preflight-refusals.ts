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

/** How `cdkd diff` previews one check of the deploy's template pre-flight. */
export type PreflightDiffVerdict =
  /** No flag lifts it: exit 3. */
  | { readonly kind: 'blocking' }
  /**
   * A deploy-only flag the diff does not take may lift it: a warning when the
   * flag would (the check passes again with `lift`'s input, or, without one,
   * the refusal names the flag), else blocking.
   */
  | {
      readonly kind: 'lifted-by-flag';
      readonly flag: string;
      readonly lift?: (resource: PropertyCheckResource) => Partial<TemplatePreflightInput>;
    }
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
  // The flag lifts only a key the SDK provider does not write
  // (`findUndeclaredProperties`): the check runs again naming every key.
  'undeclared-properties': {
    kind: 'lifted-by-flag',
    flag: '--prefer-sdk-route',
    lift: (resource) => ({
      // Only a key the flag can spell: the CLI refuses any other token.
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

/**
 * The refusal a check throws, or `undefined` when it passes. Every check
 * refuses with a plain `Error`; anything else (a `TypeError`, an AWS SDK
 * error) is no refusal the template earned, and the deploy reports it itself.
 */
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

/** One line: the checks list their resources on lines of their own. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').trim();
}

/**
 * Every condition an `Fn::If` in `value` names that this diff could not
 * settle, mapped to the value that selects an `AWS::NoValue` branch: the first
 * `Fn::If` HAVING one decides (`undefined` when none does). A condition taking
 * opposite polarities on two keys can make that assignment keep one of them;
 * past the cap that can only block, never let a refusal through.
 */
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

/**
 * The first unsettled condition under some value of which the check accepts
 * `resource`, or `undefined` when it refuses under every assignment (a check
 * reading no condition refuses under all). Run only on a refusal.
 */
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
  // Every assignment up to the cap; past it, the two uniform ones and the one
  // taking every `AWS::NoValue` branch, so a refusal no condition touches
  // still blocks and one each removal lifts still warns.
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

/**
 * `cdkd deploy`'s template pre-flight (go-to-k/cdkd#8796), previewed through
 * the SAME checks over the same resources the deploy reads (every template
 * resource but `AWS::CDK::Metadata`, unchanged ones included), so the diff
 * exits 3 wherever the deploy refuses before changing anything. Each check
 * runs per resource, so each row keeps its `Condition`. A row whose condition
 * this diff could not settle is a warning, as is one the check accepts under
 * some value of a property `Fn::If`'s unsettled condition, and a refusal a
 * deploy-only flag would lift.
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
  // One `DescribeType` per type for the whole preview, however many runs.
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
    // Keyed with the row's condition, so one refusal under an unsettled
    // condition never hides the same one standing unconditionally.
    const seen = new Set<string>();
    // Per resource: a passing template makes no AWS call (DescribeType is
    // read only for a key a type may lack), and each row keeps its condition.
    for (const resource of resources) {
      const raw = await refusalOf(check.run, [resource], input);
      if (raw === undefined) continue;
      // Masked BEFORE the line breaks are folded: a value spelled across a
      // line break is still the value.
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
        // The check accepts the row under some value of a condition this diff
        // could not settle, as the deploy may.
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
        warnings.push(`cdkd deploy refuses this unless ${verdict.flag} lifts it: ${reason}`);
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
