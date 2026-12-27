import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { canonicalJson } from './noecho-leaves.js';
import { SECRET_MASK } from './pairs.js';
import {
  holdsHiddenText,
  holdsMaskLeaf,
  isMaskLeaf,
  mentionsDynamicReferenceTo,
  valueMentionsDynamicReference,
} from './recorded-secrecy.js';

export type KnownConditions = Readonly<Record<string, boolean>>;

/** The part of `node` it evaluates to: the taken `Fn::If` branch, the element a literal index picks. */
export function takenPart(node: unknown, conditions: KnownConditions | undefined): unknown {
  let taken = node;
  while (taken !== null && typeof taken === 'object' && !Array.isArray(taken)) {
    const key = dispatchedIntrinsicKeyOf(taken);
    const args = key === undefined ? undefined : (taken as Record<string, unknown>)[key];
    if (!Array.isArray(args)) return taken;
    if (key === 'Fn::If' && args.length === 3 && typeof args[0] === 'string') {
      if (conditions === undefined || !Object.hasOwn(conditions, args[0])) return taken;
      taken = conditions[args[0]] ? args[1] : args[2];
    } else if (key === 'Fn::Select') {
      const at = selectedIndex(args);
      if (at === undefined) return taken;
      taken = (args[1] as unknown[])[at];
    } else return taken;
  }
  return taken;
}

/** The index a literal `Fn::Select` over a written list picks. */
export function selectedIndex(args: readonly unknown[]): number | undefined {
  const [index, list] = args;
  const at = typeof index === 'number' || typeof index === 'string' ? Number(index) : NaN;
  return Array.isArray(list) && Number.isInteger(at) && at >= 0 && at < list.length
    ? at
    : undefined;
}

/** The property an attribute repeats, by name: `Value`, or `Endpoint.Port` inside `Endpoint`. */
export function propertyNamedBy(
  properties: unknown,
  attributeName: string,
  conditions?: KnownConditions
): { value: unknown } | undefined {
  if (properties === null || typeof properties !== 'object') return undefined;
  if (Object.hasOwn(properties, attributeName)) {
    return { value: (properties as Record<string, unknown>)[attributeName] };
  }
  let cursor: unknown = properties;
  for (const part of attributeName.split('.')) {
    if (conditions !== undefined) cursor = takenPart(cursor, conditions);
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined;
    if (dispatchedIntrinsicKeyOf(cursor) !== undefined || !Object.hasOwn(cursor, part)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return { value: cursor };
}

/** The first segment of a path no walk of the template follows, such as into an `Fn::GetAtt`. */
export function unwalkedPropertyOf(
  properties: unknown,
  attributeName: string,
  conditions?: KnownConditions
): { value: unknown } | undefined {
  const first = attributeName.split('.')[0]!;
  if (first === attributeName || propertyNamedBy(properties, attributeName, conditions)) {
    return undefined;
  }
  const root = propertyNamedBy(properties, first);
  const taken = takenPart(root?.value, conditions);
  return taken !== null &&
    typeof taken === 'object' &&
    dispatchedIntrinsicKeyOf(taken) !== undefined
    ? { value: taken }
    : undefined;
}

function attributeReadsOf(node: unknown): Array<[string, string]> {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(attributeReadsOf);
  const record = node as Record<string, unknown>;
  const reads: Array<[string, string]> = [];
  const add = (text: string): void => {
    const dot = text.indexOf('.');
    if (dot > 0) reads.push([text.slice(0, dot), text.slice(dot + 1)]);
  };
  const getAtt = record['Fn::GetAtt'];
  if (typeof getAtt === 'string') add(getAtt);
  else if (Array.isArray(getAtt) && getAtt.every((part) => typeof part === 'string')) {
    add(getAtt.join('.'));
  }
  const sub = record['Fn::Sub'];
  const text: unknown = Array.isArray(sub) ? sub[0] : sub;
  if (typeof text === 'string') {
    for (const match of text.matchAll(/\$\{([^!}][^}]*)\}/g)) add(match[1]!);
  }
  return [...reads, ...Object.values(record).flatMap(attributeReadsOf)];
}

/** A plain `ssm` reference may be public: only the record of a property it filled tells. */
function namesSecretService(source: unknown): boolean {
  const text = JSON.stringify(source) ?? '';
  return ['secretsmanager', 'ssm-secure'].some((service) =>
    mentionsDynamicReferenceTo(text, service)
  );
}

/** `node` without the branches and elements it does not evaluate to. */
function takenParts(node: unknown, conditions: KnownConditions | undefined): unknown {
  const taken = takenPart(node, conditions);
  if (taken === null || typeof taken !== 'object') return taken;
  if (Array.isArray(taken)) return taken.map((item) => takenParts(item, conditions));
  return Object.fromEntries(
    Object.entries(taken).map(([key, child]) => [key, takenParts(child, conditions)])
  );
}

/** Whether `source` is built from a secret reference, also through attributes that repeat one. */
export function builtFromSecretReference(
  written: unknown,
  propertiesOf: (logicalId: string) => { template: unknown; recorded: unknown },
  conditions?: KnownConditions,
  seen: Set<string> = new Set()
): boolean {
  const source = takenParts(written, conditions);
  if (namesSecretService(source)) return true;
  return attributeReadsOf(source).some(([logicalId, attribute]) => {
    const step = `${logicalId}.${attribute}`;
    if (seen.has(step)) return false;
    seen.add(step);
    const { template, recorded } = propertiesOf(logicalId);
    const held = propertyNamedBy(recorded, attribute)?.value;
    if (holdsMaskLeaf(held) || valueMentionsDynamicReference(held)) return true;
    const inner =
      propertyNamedBy(template, attribute, conditions) ??
      unwalkedPropertyOf(template, attribute, conditions);
    return (
      inner !== undefined && builtFromSecretReference(inner.value, propertiesOf, conditions, seen)
    );
  });
}

/**
 * Mask an attribute or a readback that repeats a masked property by name and value: position
 * decides, since the value scan has a length floor. The resource's own physical id is kept.
 */
export function withRepeatedPropertiesMasked<
  T extends {
    physicalId?: string;
    properties: Record<string, unknown>;
    attributes?: Record<string, unknown>;
    observedProperties?: Record<string, unknown>;
  },
>(
  raw: T,
  scrubbed: T,
  /** Whether AWS may hold another secret in a property than the one its reference names. */
  mayHoldOther: (key: string) => boolean = () => true
): T {
  if (!holdsHiddenText(scrubbed.properties)) return scrubbed;
  let next = scrubbed;
  for (const field of ['attributes', 'observedProperties'] as const) {
    const bag = scrubbed[field];
    if (bag === undefined || bag === null) continue;
    let masked: Record<string, unknown> | undefined;
    for (const [name, value] of Object.entries(bag)) {
      if (value === undefined || value === null || holdsMaskLeaf(value)) continue;
      if (value === raw.physicalId) continue;
      const stored = propertyNamedBy(scrubbed.properties, name);
      if (stored === undefined || !holdsMaskLeaf(stored.value)) continue;
      const sent = propertyNamedBy(raw.properties, name);
      if (sent === undefined) continue;
      // The value scan may have spelled this one as references already. A reader's record is masked
      // as the property is; a readback keeps them, for `drift --revert` to send again.
      const read = field === 'attributes' ? raw[field]?.[name] : undefined;
      const repeats = [value, read].some(
        (held) => held !== undefined && canonicalJson(sent.value) === canonicalJson(held)
      );
      if (!repeats) continue;
      masked ??= { ...bag };
      masked[name] = stored.value;
    }
    for (const [name, value] of Object.entries(masked ?? bag)) {
      if (value === raw.physicalId) continue;
      const stored = propertyNamedBy(scrubbed.properties, name);
      // AWS returns the value it was just sent in a form of its own, such as a hash.
      const ofReferences = field === 'attributes' || mayHoldOther(name);
      const hidden = stored && withOtherSecretsMasked(value, stored.value, ofReferences);
      if (hidden === undefined || hidden === value) continue;
      masked ??= { ...bag };
      masked[name] = hidden;
    }
    if (masked !== undefined) next = { ...next, [field]: masked };
  }
  return next;
}

/**
 * AWS may hold another secret than the one sent, such as the one before a rotation, and no needle of
 * this run finds that: position decides.
 */
function withOtherSecretsMasked(held: unknown, stored: unknown, ofReferences: boolean): unknown {
  if (typeof stored === 'string') {
    return typeof held === 'string' &&
      held !== '' &&
      (isMaskLeaf(stored) || (ofReferences && namesSecretService(stored))) &&
      !holdsMaskLeaf(held) &&
      !valueMentionsDynamicReference(held)
      ? SECRET_MASK
      : held;
  }
  if (stored === null || typeof stored !== 'object') return held;
  if (held === null || typeof held !== 'object') return held;
  if (Array.isArray(stored)) {
    if (!Array.isArray(held) || held.length !== stored.length) return held;
    // AWS may reorder the list: an element the record itself holds stays as it is.
    const recorded = new Set(stored.map(canonicalJson));
    const shown = new Set(held.map(canonicalJson));
    // A secret AWS holds an earlier value of may stand at any place of such a list.
    const hidden = stored.find(
      (item) =>
        !shown.has(canonicalJson(item)) &&
        withOtherSecretsMasked(' ', item, ofReferences) === SECRET_MASK
    );
    const items = held.map((item, i) =>
      recorded.has(canonicalJson(item))
        ? item
        : withOtherSecretsMasked(
            item,
            typeof item === 'string' ? (hidden ?? stored[i]) : stored[i],
            ofReferences
          )
    );
    return items.some((item, i) => item !== held[i]) ? items : held;
  }
  let out: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(held)) {
    if (!Object.hasOwn(stored, key)) continue;
    const next = withOtherSecretsMasked(
      child,
      (stored as Record<string, unknown>)[key],
      ofReferences
    );
    if (next === child) continue;
    out ??= { ...(held as Record<string, unknown>) };
    out[key] = next;
  }
  return out ?? held;
}

/**
 * A value read from AWS for a property the record holds as a mask or a reference is that secret, or
 * AWS's own form of it. Neither may be recorded, so the attribute stays absent and is read again.
 */
export function withoutRepeatedSecrets(
  attributes: Readonly<Record<string, unknown>>,
  properties: unknown
): Readonly<Record<string, unknown>> {
  const kept = Object.entries(attributes).filter(([name]) => {
    const held = propertyNamedBy(properties, name)?.value;
    return !holdsMaskLeaf(held) && !valueMentionsDynamicReference(held);
  });
  return kept.length === Object.keys(attributes).length ? attributes : Object.fromEntries(kept);
}
