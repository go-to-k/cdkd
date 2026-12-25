import { recordedSecrecyOf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { secretNamedAttributeNamesOf } from '../../../deployment/secret-name-needles.js';
import { credentialOutputAttributeNamesOf } from '../../../provisioning/nested-output-credentials.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import type { ParentFedParameters } from './nested-noecho.js';

const OUTPUT_ATTRIBUTE_PREFIX = 'Outputs.';

function scalarText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** A passed value as the parameter text a deploy sends: list elements comma-joined. */
function parameterText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return scalarText(value);
  const elements = value.map(scalarText);
  return elements.every((element) => element !== undefined) ? elements.join(',') : undefined;
}

/**
 * The values a deploy would pass the child, read from the parent record's resolved `Parameters`.
 * A parameter the parent passes but whose recorded value is not clear (masked, a dynamic
 * reference, a NoEcho position, an unresolved intrinsic) is left unbound and its `Default`
 * dropped, so the child's pass fails closed (no outputs, export set unknown) instead of taking the
 * `Default`.
 */
export function childParametersFromParentRecord(
  parentRecord: StackState,
  childLogicalId: string,
  childTemplate: CloudFormationTemplate,
  parentFed: ParentFedParameters
): { parameters: Record<string, string>; template: CloudFormationTemplate } {
  const row = parentRecord.resources?.[childLogicalId];
  const passed = row?.properties?.['Parameters'];
  const parameters: Record<string, string> = Object.create(null) as Record<string, string>;
  const unbound = new Set<string>(parentFed.secret);
  const fingerprinted =
    row?.maskedPropertyFingerprints !== undefined &&
    Object.hasOwn(row.maskedPropertyFingerprints, 'Parameters');
  if (passed !== null && typeof passed === 'object' && !Array.isArray(passed) && !fingerprinted) {
    // The record's NoEcho positions under `Parameters`, re-rooted at the parameter's name.
    const leaves = Array.isArray(row?.noEchoLeaves)
      ? row.noEchoLeaves.filter((leaf) => leaf[0] === 'Parameters').map((leaf) => leaf.slice(1))
      : undefined;
    const source = { properties: passed, ...(leaves !== undefined && { noEchoLeaves: leaves }) };
    for (const [name, value] of Object.entries(passed as Record<string, unknown>)) {
      if (parentFed.secret.has(name)) continue;
      const text = parameterText(value);
      if (
        text === undefined ||
        recordedSecrecyOf(source, { field: 'properties', key: name }) !== 'clear'
      ) {
        unbound.add(name);
      } else {
        parameters[name] = text;
      }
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
  const source = { attributes: childRecord.outputs ?? {} };
  for (const [key, value] of Object.entries(source.attributes)) {
    const text = scalarText(value);
    if (text === undefined) continue;
    if (recordedSecrecyOf(source, { field: 'attributes', key }) !== 'clear') continue;
    attributes[`${OUTPUT_ATTRIBUTE_PREFIX}${key}`] = text;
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
 * takes the injected keys back out: the record keeps what the import read, and any change the pass
 * made to a key the row already held (a mask) stays.
 */
export async function withNestedOutputAttributes<T>(
  record: StackState,
  children: ReadonlyMap<string, StackState>,
  pass: () => Promise<T>
): Promise<T> {
  const injected: {
    logicalId: string;
    hadAttributes: boolean;
    keys: { key: string; value: string; had: boolean; prior: unknown }[];
  }[] = [];
  for (const [logicalId, childRecord] of children) {
    const row = record.resources?.[logicalId];
    if (row === undefined) continue;
    const hadAttributes = row.attributes !== undefined;
    const attributes = (row.attributes ??= {});
    const keys = Object.entries(plainNestedOutputAttributes(childRecord)).map(([key, value]) => {
      const had = Object.hasOwn(attributes, key);
      const entry = { key, value, had, prior: attributes[key] };
      attributes[key] = value;
      return entry;
    });
    injected.push({ logicalId, hadAttributes, keys });
  }
  try {
    return await pass();
  } finally {
    for (const { logicalId, hadAttributes, keys } of injected) {
      const attributes = record.resources?.[logicalId]?.attributes;
      if (attributes === undefined) continue;
      for (const { key, value, had, prior } of keys) {
        if (!had) delete attributes[key];
        else if (attributes[key] === value) attributes[key] = prior;
      }
      if (!hadAttributes && Object.keys(attributes).length === 0) {
        delete record.resources[logicalId]!.attributes;
      }
    }
  }
}
