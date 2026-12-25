import { mentionsMask } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { secretNamedAttributeNamesOf } from '../../../deployment/secret-name-needles.js';
import { credentialOutputAttributeNamesOf } from '../../../provisioning/nested-output-credentials.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import type { ParentFedParameters } from './nested-noecho.js';

const OUTPUT_ATTRIBUTE_PREFIX = 'Outputs.';

/** A value the outputs pass may read as plain text: no mask and no dynamic reference. */
function plainScalar(value: unknown): string | undefined {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string' || mentionsMask(value) || value.includes('{{resolve:')) {
    return undefined;
  }
  return value;
}

/**
 * The values a deploy would pass the child, read from the parent record's resolved `Parameters`.
 * A parameter the parent passes but whose value is not plain is left unbound and its `Default`
 * dropped, so an output reading it fails closed instead of taking the `Default`.
 */
export function childParametersFromParentRecord(
  parentRecord: StackState,
  childLogicalId: string,
  childTemplate: CloudFormationTemplate,
  parentFed: ParentFedParameters
): { parameters: Record<string, string>; template: CloudFormationTemplate } {
  const passed = parentRecord.resources?.[childLogicalId]?.properties?.['Parameters'];
  const parameters: Record<string, string> = Object.create(null) as Record<string, string>;
  const unbound = new Set<string>(parentFed.secret);
  if (passed !== null && typeof passed === 'object' && !Array.isArray(passed)) {
    for (const [name, value] of Object.entries(passed as Record<string, unknown>)) {
      if (parentFed.secret.has(name)) continue;
      const scalar = Array.isArray(value)
        ? value.every((element) => plainScalar(element) !== undefined)
          ? value.map((element) => plainScalar(element)!).join(',')
          : undefined
        : plainScalar(value);
      if (scalar === undefined) unbound.add(name);
      else parameters[name] = scalar;
    }
  } else if (passed !== undefined) {
    for (const name of Object.keys(childTemplate.Parameters ?? {})) unbound.add(name);
  }
  const declared = childTemplate.Parameters;
  if (declared === undefined || ![...unbound].some((name) => Object.hasOwn(declared, name))) {
    return { parameters, template: childTemplate };
  }
  const stripped: Record<string, unknown> = { ...declared };
  for (const name of unbound) {
    const definition = stripped[name];
    if (definition === null || typeof definition !== 'object') continue;
    const { Default: _dropped, ...rest } = definition as Record<string, unknown>;
    stripped[name] = rest;
  }
  return {
    parameters,
    template: {
      ...childTemplate,
      Parameters: stripped as NonNullable<CloudFormationTemplate['Parameters']>,
    },
  };
}

/**
 * The `Outputs.<key>` attributes a deploy gives a nested-stack row, read from the child's record.
 * An output that is not plain text, or names a secret, is left out: an output of the parent
 * reading it then fails closed.
 */
export function plainNestedOutputAttributes(childRecord: StackState): Record<string, string> {
  const attributes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(childRecord.outputs ?? {})) {
    const plain = plainScalar(value);
    if (plain !== undefined) attributes[`${OUTPUT_ATTRIBUTE_PREFIX}${key}`] = plain;
  }
  const secret = new Set([
    ...secretNamedAttributeNamesOf(attributes, childRecord.resources ?? {}, undefined),
    ...credentialOutputAttributeNamesOf(attributes, childRecord),
  ]);
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(attributes)) {
    if (!secret.has(name)) result[name] = value as string;
  }
  return result;
}

/**
 * Whether an Output may read a nested stack's outputs: its JSON names one of `nestedLogicalIds`
 * as a `Fn::GetAtt` target (either form) or a `Fn::Sub` variable. Over-approximates, so the caller only ever
 * runs the pass later than it needs to.
 */
export function outputsMayReadNestedStacks(
  template: CloudFormationTemplate,
  nestedLogicalIds: Iterable<string>
): boolean {
  const outputs = JSON.stringify(template.Outputs ?? {});
  for (const id of nestedLogicalIds) {
    const quoted = JSON.stringify(id);
    if (
      outputs.includes(quoted) ||
      outputs.includes(`${quoted.slice(0, -1)}.`) ||
      outputs.includes(`\${${id}.`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Runs `pass` with each migrated child's plain outputs as its nested-stack row's attributes, then
 * puts the rows' recorded attributes back: the record keeps what the import read.
 */
export async function withNestedOutputAttributes<T>(
  record: StackState,
  children: ReadonlyMap<string, StackState>,
  pass: () => Promise<T>
): Promise<T> {
  const restore: [string, Record<string, unknown> | undefined][] = [];
  for (const [logicalId, childRecord] of children) {
    const row = record.resources?.[logicalId];
    if (row === undefined) continue;
    restore.push([logicalId, row.attributes]);
    row.attributes = { ...(row.attributes ?? {}), ...plainNestedOutputAttributes(childRecord) };
  }
  try {
    return await pass();
  } finally {
    for (const [logicalId, attributes] of restore) {
      const row = record.resources[logicalId]!;
      if (attributes === undefined) delete row.attributes;
      else row.attributes = attributes;
    }
  }
}
