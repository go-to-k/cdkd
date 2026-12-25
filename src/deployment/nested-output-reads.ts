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
import { noEchoLeavesOf } from './secret-redaction/noecho-leaves.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
import type { NestedOutputSupply } from './nested-output-supply.js';
import { takenFnIfArms } from './recreate-target-readers.js';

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
      // The engine compares the values it reads before it writes such an edit.
      (change.attributeChanges?.length ?? 0) > 0 ||
      change.nestedChildHeal === true ||
      change.nestedStackTagsChanged === true ||
      change.nestedOutputsRead === true));

/**
 * A nested stack output holding a secret piece is recorded only as `***`, so a resource this deploy
 * sends can get its value only from a run of the child. A nested stack resolves its own outputs
 * for its parent, so there they count as readers too. Call after the plan checks: they refuse a
 * reader of a child that does not run.
 */
export async function markNestedOutputReadRuns(args: {
  changes: ReadonlyMap<string, ResourceChange>;
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>>;
  recreated?: ReadonlySet<string> | undefined;
  nestedChild: boolean;
  supply: NestedOutputSupply;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  /** Whether a row is planned only because a `NoEcho` value may have moved, and it did not. */
  unmoved?: ((change: ResourceChange) => Promise<boolean>) | undefined;
}): Promise<void> {
  const masked = new Map<string, ReadonlySet<string>>();
  for (const change of args.changes.values()) {
    if (change.resourceType !== NESTED_STACK_TYPE) continue;
    const outputs = maskedOutputsOf(args.resources[change.logicalId]);
    if (outputs.size > 0) masked.set(change.logicalId, outputs);
  }
  if (masked.size === 0) return;
  const marked = new Set<string>();
  const readsOf = (value: unknown): Array<[string, string]> => {
    const reads: Array<[string, string]> = [];
    eachAttributeRead(takenFnIfArms(value, args.conditions ?? {}), (target, attribute) => {
      for (const output of masked.get(target) ?? []) {
        if (attribute === undefined || attribute === output) reads.push([target, output]);
      }
    });
    return reads;
  };
  const propertiesOf = (id: string): unknown => args.template.Resources[id]?.Properties;
  const pending: unknown[] = args.nestedChild ? Object.values(args.template.Outputs ?? {}) : [];
  const readers = [...args.changes.values()].filter(
    (change) =>
      (resolvesProperties(change) || args.recreated?.has(change.logicalId) === true) &&
      readsOf(propertiesOf(change.logicalId)).length > 0
  );
  const inputs = [...pending, ...readers.map(({ logicalId }) => propertiesOf(logicalId))];
  const children = new Set(inputs.flatMap(readsOf).map(([target]) => target));
  const unmoved: ResourceChange[] = [];
  for (const change of new Set([...readers, ...[...children].map((id) => args.changes.get(id)!)])) {
    if (args.recreated?.has(change.logicalId) === true) continue;
    if ((await args.unmoved?.(change)) === true) unmoved.push(change);
  }
  for (const change of unmoved) {
    change.propertyChanges = [];
    if ((change.attributeChanges?.length ?? 0) === 0) change.changeType = 'NO_CHANGE';
  }
  for (const change of readers) {
    if (args.recreated?.has(change.logicalId) === true || resolvesProperties(change)) {
      pending.push(propertiesOf(change.logicalId));
    }
  }
  while (pending.length > 0) {
    const reads = readsOf(pending.pop());
    const rows = new Set<string>();
    let supplied = true;
    for (const [target, output] of reads) {
      const change = args.changes.get(target)!;
      if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;
      // An edited child may supply what its last record does not.
      if ((change.propertyChanges?.length ?? 0) === 0 || change.changeType === 'NO_CHANGE') {
        const supply = await args.supply(target, output);
        if (supply === 'text') continue;
        supplied &&= supply;
      }
      rows.add(target);
    }
    // The reader is refused either way, so do not run a child for it.
    if (!supplied) continue;
    for (const target of rows) {
      if (marked.has(target)) continue;
      marked.add(target);
      const change = args.changes.get(target)!;
      if (change.changeType === 'NO_CHANGE') {
        change.changeType = 'UPDATE';
        change.propertyChanges = [];
      }
      change.nestedOutputsRead = true;
      pending.push(propertiesOf(target));
    }
  }
}

/** A nested stack that runs only so that a reader gets its output. */
export function runsForOutputsOnly(change: ResourceChange): boolean {
  return (
    change.nestedOutputsRead === true &&
    change.changeType === 'UPDATE' &&
    (change.propertyChanges?.length ?? 0) === 0 &&
    change.nestedChildHeal !== true &&
    change.nestedStackTagsChanged !== true
  );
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
