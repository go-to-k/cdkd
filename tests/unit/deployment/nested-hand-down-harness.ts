/**
 * The nested-stack hand-down harness (go-to-k/cdkd#3156, #7230, #7284,
 * #7291): the deploy engine's sequence for an `AWS::CloudFormation::Stack`
 * row and for a child resource, driven through the REAL resolver.
 *
 * A row: resolve `Parameters` into a fresh bag (inheriting the parent row's
 * associations when nested), run the carry over the SAME source object
 * (`recordNestedStackParameterExpressions`), and persist it through
 * `redactSecretsForState` on a marked copy. A child mirrors the child engine:
 * its resource bag inherits the parent row's associations, its parameters
 * resolve with the parent row's bag as `inheritedSecrets`, and the save
 * walks its record twice.
 *
 * The importing test file owns the AWS mocks (`vi.mock` is hoisted over this
 * module's imports too).
 */
import { expect } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import {
  inheritNestedStackParameterAssociations,
  recordNestedStackParameterExpressions,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import { TEMPLATE_DERIVED_RULES } from '../../../src/deployment/secret-redaction/rules.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';

export const NESTED = 'AWS::CloudFormation::Stack';
export const TEMPLATE_URL = 'https://s3.amazonaws.com/bucket/child.json';

/**
 * A template declaring `values`' keys as String parameters, the values bound,
 * and two conditions.
 */
export function contextFor(
  values: Record<string, string>,
  bag: RecordedSecretValues,
  inheritedSecrets?: RecordedSecretValues
) {
  return {
    template: {
      Parameters: Object.fromEntries(Object.keys(values).map((k) => [k, { Type: 'String' }])),
      Resources: {},
    } as CloudFormationTemplate,
    resources: {},
    parameters: values,
    // For the `Fn::If` cases (issue #3306); no other case names a condition.
    conditions: { On: true, Off: false },
    recordedSecretValues: bag,
    ...(inheritedSecrets ? { inheritedSecrets } : {}),
  };
}

/**
 * One `AWS::CloudFormation::Stack` row through the engine's sequence: resolve
 * `parameters` into a fresh bag, run the carry over the same source object,
 * and persist the row. `inheritedSecrets` makes it a nested engine's row.
 */
export async function deployRow(
  parameters: Record<string, unknown>,
  bound: Record<string, string> = {},
  inheritedSecrets?: RecordedSecretValues,
  // A resolver and a bag to reuse, and resolutions of the same row source to
  // run into that bag first (the cache and conflict cases).
  reuse: {
    resolver?: IntrinsicFunctionResolver;
    earlier?: ReadonlyArray<IntrinsicFunctionResolver>;
  } = {}
) {
  const bag: RecordedSecretValues = new Map();
  if (inheritedSecrets) inheritNestedStackParameterAssociations(bag, inheritedSecrets);
  const source = { TemplateURL: TEMPLATE_URL, Parameters: parameters };
  for (const earlier of reuse.earlier ?? []) {
    await earlier.resolve(source, contextFor(bound, bag, inheritedSecrets) as never);
  }
  const resolver = reuse.resolver ?? new IntrinsicFunctionResolver('us-east-1');
  const resolved = (await resolver.resolve(source, contextFor(bound, bag, inheritedSecrets) as never)) as {
    Parameters: Record<string, unknown>;
  };
  recordNestedStackParameterExpressions(bag, NESTED, resolved, source);
  const record = redactSecretsForState(structuredClone(resolved), bag, source, TEMPLATE_DERIVED_RULES, true) as {
    Parameters: Record<string, unknown>;
  };
  return { bag, resolved, record };
}

/** A child resource consuming `name` through `{ Ref }`, persisted by the child engine's walk. */
export async function childPersist(parentRowBag: RecordedSecretValues, name: string, value: string): Promise<unknown> {
  const bag: RecordedSecretValues = new Map();
  inheritNestedStackParameterAssociations(bag, parentRowBag);
  const source = { Value: { Ref: name } };
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const resolved = (await resolver.resolve(
    source,
    contextFor({ [name]: value }, bag, parentRowBag) as never
  )) as Record<string, unknown>;
  const record = redactSecretsForState(structuredClone(resolved), bag, source, TEMPLATE_DERIVED_RULES, true) as {
    Value: unknown;
  };
  return record.Value;
}

/**
 * A child resource whose properties are `source`, reading the parameter
 * `name` bound to `value`, through the child engine's sequence (the
 * parameter resolution, then the resource), persisted twice as the save's
 * second walk does. Returns the persisted bag; each walk must persist the
 * same one: a writer saving after the first alone (the rollback journal) must
 * not hold what the second would mask.
 */
export async function childResourcePersist(
  parentRowBag: RecordedSecretValues,
  value: string,
  source: Record<string, unknown>,
  name = 'Deep'
): Promise<Record<string, unknown>> {
  const bag: RecordedSecretValues = new Map();
  inheritNestedStackParameterAssociations(bag, parentRowBag);
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const context = contextFor({ [name]: value }, bag, parentRowBag);
  await resolver.resolveParameters(context.template, { [name]: value }, { inheritedSecrets: parentRowBag });
  const resolved = (await resolver.resolve(source, context as never)) as Record<string, unknown>;
  const once = redactSecretsForState(structuredClone(resolved), bag, source, TEMPLATE_DERIVED_RULES, true);
  const record = redactSecretsForState(structuredClone(once), bag, source, TEMPLATE_DERIVED_RULES, true) as Record<
    string,
    unknown
  >;
  expect(once).toEqual(record);
  return record;
}

/** {@link childResourcePersist} of one `Value` property holding `node`, which reads `Deep`. */
export async function grandchildPersist(middleRowBag: RecordedSecretValues, deepValue: string, node: unknown): Promise<unknown> {
  return (await childResourcePersist(middleRowBag, deepValue, { Value: node }))['Value'];
}
