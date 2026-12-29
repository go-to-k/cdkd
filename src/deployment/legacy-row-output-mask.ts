import { holdsMaskLeaf, mentionsDynamicReference } from './secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { StackState } from '../types/state.js';
import { displayIdent, displayStackName } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { boundParameterText } from '../utils/parameter-types.js';
import { SECRET_MASK } from './secret-redaction.js';
import { readsNoEchoSource, type NoEchoPositionSources } from './secret-redaction/noecho-leaves.js';
import { SPELLED_SECRET_REFERENCE_PREFIXES } from './secret-redaction/anchors.js';
import { isCustomResourceType } from './export-change-guard.js';
import { markNonRetryable } from './retryable-errors.js';
import { NESTED_STACK_RESOURCE_TYPE } from './rollback-executor/types.js';
import type {
  ChildTemplateLoader,
  NestedTemplate,
} from './masked-property-fingerprints/input-walk.js';
import { childTemplateLoader } from './nested-output-templates.js';
import { getCurrentNestedStackContext } from '../provisioning/nested-stack-context.js';
import {
  mixesDynamicReference,
  templateMixesDynamicReference,
} from '../cli/commands/diff-recursive/passed-secret-display.js';
import { nestedRowParametersByName } from './secret-redaction/nested-row-parameters.js';

const OUTPUT_PREFIX = 'Outputs.';

/**
 * Older records hold secret-derived child outputs in plaintext in `attributes['Outputs.<K>']`;
 * read those as `***`, before anything else reads them.
 */
export function maskLegacyTaintedRowOutputs(
  state: StackState,
  template: CloudFormationTemplate,
  stackName: string,
  childTemplate: ChildTemplateLoader | undefined = childTemplateLoader(
    getCurrentNestedStackContext()?.nestedTemplates
  )
): LegacyMaskedReads {
  const masked = new Map<string, Map<string, string>>();
  const rows = (template.Resources ?? {}) as Record<string, unknown>;
  for (const [logicalId, rawRow] of Object.entries(rows)) {
    const row = rawRow as { Type?: unknown; Properties?: Record<string, unknown> } | null;
    if (row?.Type !== NESTED_STACK_RESOURCE_TYPE) continue;
    const record = Object.hasOwn(state.resources ?? {}, logicalId)
      ? state.resources[logicalId]
      : undefined;
    const attributes = record?.attributes;
    if (attributes === undefined || record?.outputsHoldNoPlaintext === true) continue;
    const plainOutputs = Object.keys(attributes).filter(
      (key) =>
        key.startsWith(OUTPUT_PREFIX) &&
        typeof attributes[key] === 'string' &&
        !holdsMaskLeaf(attributes[key])
    );
    if (plainOutputs.length === 0) continue;
    const mixedKeys = recordedSecretKeys(record?.properties);
    const child = childTemplate?.(logicalId);
    if (child === undefined) {
      if (mixedKeys.size === 0) continue;
      throw refusal(
        stackName,
        logicalId,
        plainOutputs.map((key) => key.slice(OUTPUT_PREFIX.length))
      );
    }
    const derived = derivedOutputsOf(
      child,
      mixedKeys,
      plainParameterValues(recordOf(record?.properties)['Parameters']),
      0
    );
    if (derived !== ALL_OUTPUTS && derived.size === 0) continue;
    const passed = Object.values(recordOf(recordOf(record?.properties)['Parameters']));
    const isDerived = (value: unknown): boolean => {
      const only = {
        ...child,
        template: { ...child.template, Outputs: { Only: { Value: value } } },
      };
      const found = derivedOutputsOf(
        only as NestedTemplate,
        mixedKeys,
        plainParameterValues(recordOf(record?.properties)['Parameters']),
        0
      );
      return found === ALL_OUTPUTS || found.size > 0;
    };
    for (const key of plainOutputs) {
      const name = key.slice(OUTPUT_PREFIX.length);
      if (derived !== ALL_OUTPUTS && !derived.has(name)) continue;
      // The output is a parameter as recorded, its reference still in it.
      if (mentionsDynamicReference(attributes[key] as string) && passed.includes(attributes[key]))
        continue;
      if (
        isJudgedRow(record) &&
        mentionsDynamicReference(attributes[key] as string) &&
        keepsDerivedText(recordOf(recordOf(child.template.Outputs)[name])['Value'], isDerived)
      ) {
        continue;
      }
      let reads = masked.get(logicalId);
      if (reads === undefined) masked.set(logicalId, (reads = new Map()));
      reads.set(key, attributes[key] as string);
      attributes[key] = SECRET_MASK;
    }
  }
  return masked;
}

/** Holds legacy PLAINTEXT: in memory only, never log, persist or print it. */
export type LegacyMaskedReads = ReadonlyMap<string, ReadonlyMap<string, string>>;

const ALL_OUTPUTS = Symbol('all-outputs');
type DerivedOutputs = ReadonlySet<string> | typeof ALL_OUTPUTS;

/** Written by a cdkd that records a secret-derived output as its reference or `***`. */
function isJudgedRow(record: { secretNamedAttributes?: unknown } | undefined): boolean {
  const names = record?.secretNamedAttributes;
  return Array.isArray(names) && names.length === 0;
}

/**
 * Whether `value` carries every secret-derived part whole. A part cut out of one can stand in an
 * older record as plaintext beside another part's reference.
 */
function keepsDerivedText(
  value: unknown,
  isDerived: (value: unknown) => boolean,
  depth = 0
): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof value === 'string' || !isDerived(value)) return true;
  const node = recordOf(value);
  const keep = (part: unknown): boolean => keepsDerivedText(part, isDerived, depth + 1);
  if (typeof node['Ref'] === 'string') return true;
  const join = node['Fn::Join'];
  if (Array.isArray(join)) {
    return typeof join[0] === 'string' && Array.isArray(join[1]) && join[1].every(keep);
  }
  const sub = node['Fn::Sub'];
  const [text, variables] = Array.isArray(sub) ? (sub as unknown[]) : [sub, {}];
  if (typeof text !== 'string') return false;
  return (
    Object.values(recordOf(variables)).every(keep) &&
    [...text.matchAll(/\$\{([^!}][^}]*)\}/g)].every(
      ([, name]) =>
        !name!.includes('.') ||
        Object.hasOwn(recordOf(variables), name!) ||
        keep({ 'Fn::GetAtt': name })
    )
  );
}

const MAX_DEPTH = 32;

/**
 * A resource's `Ref` or `Arn` is deliberately not derived: current records keep it, and masking it
 * would refuse a parent reading it.
 */
function derivedOutputsOf(
  entry: NestedTemplate,
  tainted: ReadonlySet<string>,
  passedValues: Readonly<Record<string, string | undefined>>,
  depth: number
): DerivedOutputs {
  if (depth > MAX_DEPTH) return ALL_OUTPUTS;
  const template = entry.template;
  const resources = recordOf(template.Resources);
  const rowMemo = new Map<string, DerivedOutputs>();
  const attributeMemo = new Map<string, Map<string, boolean>>();
  const sources: NoEchoPositionSources = {
    parameters: tainted,
    attributeIsNoEcho: (id, attribute) => attributeIsDerived(id, attribute),
    conditions: knownConditions(template, passedValues),
  };
  const rowDerived = (id: string): DerivedOutputs => {
    const known = rowMemo.get(id);
    if (known !== undefined) return known;
    rowMemo.set(id, new Set());
    const parameters =
      nestedRowParametersByName(recordOf(recordOf(resources[id])['Properties'])['Parameters']) ??
      {};
    const passed = new Set<string>();
    for (const [key, value] of Object.entries(parameters)) {
      if (composesSecretReference(value) || readsNoEchoSource(value, sources)) passed.add(key);
    }
    let result: DerivedOutputs = new Set();
    if (passed.size > 0) {
      const grandchild = entry.childTemplate(id);
      result =
        grandchild === undefined
          ? ALL_OUTPUTS
          : derivedOutputsOf(grandchild, passed, plainParameterValues(parameters), depth + 1);
    }
    rowMemo.set(id, result);
    return result;
  };
  const attributeIsDerived = (id: string, attribute: string): boolean => {
    if (!Object.hasOwn(resources, id)) return false;
    const resource = recordOf(resources[id]);
    if (resource['Type'] === NESTED_STACK_RESOURCE_TYPE) {
      if (!attribute.startsWith(OUTPUT_PREFIX)) return false;
      const derived = rowDerived(id);
      return derived === ALL_OUTPUTS || derived.has(attribute.slice(OUTPUT_PREFIX.length));
    }
    const properties = recordOf(resource['Properties']);
    // A custom resource may echo any input under any attribute name, so its whole property bag
    // decides.
    const type = resource['Type'];
    if (typeof type === 'string' && isCustomResourceType(type)) {
      return Object.keys(properties).some((property) =>
        propertyIsDerived(id, properties, property)
      );
    }
    const property = attribute.split('.')[0]!;
    return propertyIsDerived(id, properties, property);
  };
  const propertyIsDerived = (
    id: string,
    properties: Record<string, unknown>,
    property: string
  ): boolean => {
    if (!Object.hasOwn(properties, property)) return false;
    let memo = attributeMemo.get(id);
    if (memo === undefined) attributeMemo.set(id, (memo = new Map()));
    const known = memo.get(property);
    if (known !== undefined) return known;
    memo.set(property, false);
    const reads =
      composesSecretReference(properties[property]) ||
      readsNoEchoSource(properties[property], sources);
    memo.set(property, reads);
    return reads;
  };
  const derived = new Set<string>();
  for (const [name, output] of Object.entries(recordOf(template.Outputs))) {
    if (readsNoEchoSource(recordOf(output)['Value'], sources)) derived.add(name);
  }
  return derived;
}

/**
 * A passed non-plain value stays `undefined`, never the template `Default`: a secret must not pick
 * the `Default`'s branch.
 */
function plainParameterValues(parameters: unknown): Record<string, string | undefined> {
  const values = Object.create(null) as Record<string, string | undefined>;
  for (const [key, value] of Object.entries(recordOf(parameters))) {
    const plain =
      typeof value === 'string' && !mentionsDynamicReference(value) && !holdsMaskLeaf(value);
    values[key] = plain ? value : undefined;
  }
  return values;
}

function knownConditions(
  template: CloudFormationTemplate,
  passedValues: Readonly<Record<string, string | undefined>>
): Record<string, boolean> {
  const declared = recordOf(template.Conditions);
  const parameters = recordOf(template.Parameters);
  const verdicts = Object.create(null) as Record<string, boolean>;
  const visiting = new Set<string>();
  const asWritten = (value: unknown): string | undefined =>
    typeof value === 'string' && !mentionsDynamicReference(value) ? value : undefined;
  const valueOf = (node: unknown): string | undefined => {
    if (typeof node === 'string') return asWritten(node);
    const ref = recordOf(node)['Ref'];
    if (typeof ref !== 'string' || Object.keys(recordOf(node)).length !== 1) return undefined;
    if (!Object.hasOwn(parameters, ref)) return undefined;
    if (!comparesAsWritten(recordOf(parameters[ref])['Type'])) return undefined;
    const given = Object.hasOwn(passedValues, ref)
      ? passedValues[ref]
      : asWritten(recordOf(parameters[ref])['Default']);
    // The binary that wrote the record bound the value untrimmed, a current one trims it: either.
    return given === undefined || boundParameterText(given) !== given ? undefined : given;
  };
  const evaluate = (node: unknown): boolean | undefined => {
    const record = recordOf(node);
    if (Object.keys(record).length !== 1) return undefined;
    const [key, argument] = Object.entries(record)[0]!;
    const list = Array.isArray(argument) ? (argument as unknown[]) : undefined;
    if (key === 'Condition')
      return typeof argument === 'string' ? conditionOf(argument) : undefined;
    if (key === 'Fn::Equals' && list?.length === 2) {
      const [left, right] = [valueOf(list[0]), valueOf(list[1])];
      return left === undefined || right === undefined ? undefined : left === right;
    }
    if (key === 'Fn::Not' && list?.length === 1) {
      const inner = evaluate(list[0]);
      return inner === undefined ? undefined : !inner;
    }
    if ((key === 'Fn::And' || key === 'Fn::Or') && list !== undefined && list.length > 0) {
      const each = list.map(evaluate);
      if (each.some((verdict) => verdict === undefined)) return undefined;
      return key === 'Fn::And' ? each.every(Boolean) : each.some(Boolean);
    }
    return undefined;
  };
  const conditionOf = (name: string): boolean | undefined => {
    if (Object.hasOwn(verdicts, name)) return verdicts[name];
    if (!Object.hasOwn(declared, name) || visiting.has(name)) return undefined;
    visiting.add(name);
    const verdict = evaluate(declared[name]);
    visiting.delete(name);
    if (verdict !== undefined) verdicts[name] = verdict;
    return verdict;
  };
  for (const name of Object.keys(declared)) conditionOf(name);
  return verdicts;
}

function comparesAsWritten(type: unknown): boolean {
  if (type === undefined || type === 'String') return true;
  if (typeof type !== 'string' || !type.startsWith('AWS::')) return false;
  return !type.startsWith('AWS::SSM::Parameter::') && !type.includes('List<');
}

function composesSecretReference(value: unknown): boolean {
  if (!templateMixesDynamicReference(value)) return false;
  const text = JSON.stringify(value) ?? '';
  return SPELLED_SECRET_REFERENCE_PREFIXES.some((prefix) => text.includes(prefix));
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Decide from the record, not the template: a public `ssm` reference is persisted resolved, so its
 * row is not secret.
 */
function recordedSecretKeys(properties: Record<string, unknown> | undefined): Set<string> {
  const keys = new Set<string>();
  const parameters = properties?.['Parameters'];
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return keys;
  }
  for (const [key, value] of Object.entries(parameters as Record<string, unknown>)) {
    if (typeof value !== 'string') continue;
    if (mixesDynamicReference(value) || holdsMaskLeaf(value)) keys.add(key);
  }
  return keys;
}

function refusal(stackName: string, rowId: string, outputs: readonly string[]): Error {
  return markNonRetryable(
    new Error(
      `Refusing to deploy ${displayStackName(stackName)}: the record of nested stack ${displayIdent(rowId)} ` +
        `holds output(s) ${outputs.map((output) => displayIdent(output)).join(', ')} as recorded before cdkd masked a ` +
        `secret-derived nested output, and the row passes a parameter mixing a secret ` +
        `reference with other text, but the child template cannot be read to tell which ` +
        `outputs derive from it. Redeploy that nested stack (change a property of the row, or run ` +
        `${proseQuoted(cdkdRemedy('cdkd deploy', '--replace-resource', rowId))} where a replacement is acceptable) ` +
        `so its outputs are recorded again.`
    )
  );
}
