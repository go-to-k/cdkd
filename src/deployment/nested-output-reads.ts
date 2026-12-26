import type { ResourceChange, ResourceState } from '../types/state.js';
import {
  getAttTarget,
  intrinsicKey,
  isPlainObject,
  NESTED_OUTPUT_PREFIX,
  NESTED_STACK_TYPE,
  subPlaceholders,
  type MaskedInputSources,
} from './masked-property-fingerprints/input-walk.js';
import { referenceTextOfOutput } from './masked-property-fingerprints/value-text.js';
import { getAttAttribute } from './masked-property-fingerprints/nested-outputs.js';
import { noEchoLeavesOf } from './secret-redaction/noecho-leaves.js';
import { rebuildableLeaves } from './secret-redaction/masked-sources.js';

/** Calls `read` for each attribute `value` reads; an attribute name computed at deploy is undefined. */
export function eachAttributeRead(
  value: unknown,
  read: (target: string, attribute: string | undefined) => void
): void {
  if (Array.isArray(value)) {
    for (const item of value) eachAttributeRead(item, read);
    return;
  }
  if (!isPlainObject(value)) return;
  const key = intrinsicKey(value);
  if (key === 'Fn::GetAtt') {
    const target = getAttTarget(value[key]);
    if (target !== undefined) read(target, getAttAttribute(value[key], target));
  }
  if (key === 'Fn::Sub') {
    const operand = value[key];
    const text = Array.isArray(operand) ? (operand[0] as unknown) : operand;
    for (const name of typeof text === 'string' ? subPlaceholders(text) : []) {
      const dot = name.indexOf('.');
      if (dot > 0) read(name.slice(0, dot), name.slice(dot + 1));
    }
  }
  for (const child of Object.values(value)) eachAttributeRead(child, read);
}

export function readsNestedOutput(
  value: unknown,
  resources: Readonly<Record<string, ResourceState>>
): boolean {
  let found = false;
  eachAttributeRead(value, (target, attribute) => {
    found ||=
      Object.hasOwn(resources, target) &&
      resources[target]?.resourceType === NESTED_STACK_TYPE &&
      (attribute === undefined || attribute.startsWith(NESTED_OUTPUT_PREFIX));
  });
  return found;
}

export function recordedAttribute(record: ResourceState, attribute: string): unknown {
  const attributes: unknown = record.attributes;
  if (!isPlainObject(attributes)) return undefined;
  for (const name of [attribute, attribute.split('.')[0]!]) {
    if (Object.hasOwn(attributes, name)) return attributes[name];
  }
  return undefined;
}

/**
 * Whether the deploy has the value that the record of nested stack `row` holds as `***`: from the
 * sources recorded beside it, or from the references its output is built of.
 */
export function nestedOutputGiver(
  resources: Readonly<Record<string, ResourceState>>,
  sources: MaskedInputSources | undefined
): (row: string, attribute: string) => boolean {
  return (row, attribute) =>
    (Object.hasOwn(resources, row) &&
      rebuildableLeaves(resources[row]!, attribute) !== undefined) ||
    (sources !== undefined && referenceTextOfOutput(row, attribute, sources) !== undefined);
}

/**
 * Whether a nested stack got the template and the parameters of its last deploy. A parameter
 * filled from a NoEcho value may have changed unseen, unless `held` names it as proven equal.
 */
export function nestedInputsUnchanged(
  change: ResourceChange,
  record: ResourceState,
  held: ReadonlySet<string> = new Set()
): boolean {
  return (
    change.resourceType === NESTED_STACK_TYPE &&
    record.provisionedBy !== 'cc-api' &&
    !(change.propertyChanges ?? []).some(
      ({ path, noEchoPromoted }) => path !== 'Tags' && !(noEchoPromoted === true && held.has(path))
    ) &&
    (held.has('Parameters') ||
      !(noEchoLeavesOf(record) ?? []).some(([key]) => key === 'Parameters'))
  );
}

/** Whether `value` reads nested outputs, and nothing else this deploy changed. */
export function readsOnlyUnchangedChildren(
  value: unknown,
  unchangedChildRuns: ReadonlySet<string>,
  plan: ReadonlyMap<string, ResourceChange> | undefined
): boolean {
  let reads = false;
  let only = true;
  eachAttributeRead(value, (target) => {
    if (unchangedChildRuns.has(target)) reads = true;
    else only &&= plan?.get(target)?.changeType === 'NO_CHANGE';
  });
  return reads && only;
}
