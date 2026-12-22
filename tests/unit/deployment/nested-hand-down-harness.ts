/** The importing test file must declare the AWS mocks. */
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
    conditions: { On: true, Off: false },
    recordedSecretValues: bag,
    ...(inheritedSecrets ? { inheritedSecrets } : {}),
  };
}

export async function deployRow(
  parameters: Record<string, unknown>,
  bound: Record<string, string> = {},
  inheritedSecrets?: RecordedSecretValues,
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
 * Persists twice and both must match: a writer saving after the first walk alone must not hold
 * what the second would mask.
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

export async function grandchildPersist(middleRowBag: RecordedSecretValues, deepValue: string, node: unknown): Promise<unknown> {
  return (await childResourcePersist(middleRowBag, deepValue, { Value: node }))['Value'];
}
