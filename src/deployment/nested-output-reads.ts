import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import {
  getAttTarget,
  intrinsicKey,
  isPlainObject,
  NESTED_OUTPUT_PREFIX,
  NESTED_STACK_TYPE,
  subPlaceholders,
} from './masked-property-fingerprints/input-walk.js';
import { getAttAttribute } from './masked-property-fingerprints/nested-outputs.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';

/** Calls `read` for each attribute `value` reads; an attribute name computed at deploy is undefined. */
function eachAttributeRead(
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

function maskedOutputsOf(record: ResourceState | undefined): ReadonlySet<string> {
  const attributes = record?.attributes;
  if (
    record?.resourceType !== NESTED_STACK_TYPE ||
    record.provisionedBy === 'cc-api' ||
    !isPlainObject(attributes)
  ) {
    return new Set();
  }
  return new Set(
    Object.keys(attributes).filter(
      (name) => name.startsWith(NESTED_OUTPUT_PREFIX) && holdsMaskLeaf(attributes[name])
    )
  );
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

const resolvesProperties = (change: ResourceChange): boolean =>
  change.changeType === 'CREATE' ||
  (change.changeType === 'UPDATE' &&
    ((change.propertyChanges?.length ?? 0) > 0 ||
      change.nestedChildHeal === true ||
      change.nestedStackTagsChanged === true ||
      change.nestedOutputsRead === true));

/**
 * A nested stack output holding a secret piece is recorded only as `***`, so a resource this deploy
 * sends can get its value only from a run of the child. A nested stack resolves its own outputs
 * for its parent, so there they count as readers too.
 */
export function markNestedOutputReadRuns(args: {
  changes: ReadonlyMap<string, ResourceChange>;
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>>;
  nestedChild: boolean;
}): void {
  const masked = new Map<string, ReadonlySet<string>>();
  for (const change of args.changes.values()) {
    if (change.resourceType !== NESTED_STACK_TYPE) continue;
    const outputs = maskedOutputsOf(args.resources[change.logicalId]);
    if (outputs.size > 0) masked.set(change.logicalId, outputs);
  }
  if (masked.size === 0) return;
  const pending: unknown[] = [...args.changes.values()]
    .filter(resolvesProperties)
    .map(({ logicalId }) => args.template.Resources[logicalId]?.Properties);
  if (args.nestedChild) pending.push(args.template.Outputs);
  while (pending.length > 0) {
    eachAttributeRead(pending.pop(), (target, attribute) => {
      const outputs = masked.get(target);
      if (outputs === undefined || (attribute !== undefined && !outputs.has(attribute))) return;
      masked.delete(target);
      const change = args.changes.get(target)!;
      if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') return;
      if (change.changeType === 'NO_CHANGE') {
        change.changeType = 'UPDATE';
        change.propertyChanges = [];
      }
      change.nestedOutputsRead = true;
      pending.push(args.template.Resources[target]?.Properties);
    });
  }
}
