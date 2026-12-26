import type { ReferenceProvenance, ResourceState } from '../../types/state.js';
import type { MaskedSource } from '../../types/state/resource-state.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { maskedSourcesOf, sourceOf } from './masked-sources.js';
import { SECRET_MASK, type RecordedSecretValues } from './pairs.js';
import { dynamicReferenceSpans } from './redact-path/reference-tokens.js';

/** Text and secrets in a row: no two texts side by side, and no row inside a row. */
type Parts = readonly MaskedSource[];

const isText = (part: MaskedSource | undefined): part is string => typeof part === 'string';

export function partsOf(source: MaskedSource): Parts {
  const flat = (node: MaskedSource): MaskedSource[] => {
    if (Array.isArray(node)) return node.flatMap(flat);
    if (typeof node === 'string') return [node];
    if ('base64' in node) return [{ base64: [...partsOf(node.base64)] }];
    return 'cut' in node ? [{ cut: node.cut, of: [...partsOf(node.of)] }] : [node];
  };
  const out: MaskedSource[] = [];
  for (const part of flat(source)) {
    const last = out.at(-1);
    if (isText(part) && isText(last)) out[out.length - 1] = last + part;
    else if (part !== '') out.push(part);
  }
  return out;
}

/** Whether `inner` stands in `outer`, at any depth. Its first and last text may go on in `outer`. */
export function holdsParts(outer: Parts, inner: Parts): boolean {
  const same = (part: MaskedSource, at: number): boolean => {
    const other = outer[at];
    if (other === undefined) return false;
    return JSON.stringify(part) === JSON.stringify(other);
  };
  for (let start = 0; start + inner.length <= outer.length; start++) {
    const matches = inner.every((part, index) => {
      const other = outer[start + index];
      if (!isText(part) || !isText(other)) return same(part, start + index);
      if (inner.length === 1) return other.includes(part);
      if (index === 0) return other.endsWith(part);
      return index === inner.length - 1 ? other.startsWith(part) : other === part;
    });
    if (matches) return true;
  }
  return outer.some((part) => {
    if (isText(part) || Array.isArray(part)) return false;
    if ('base64' in part) return holdsParts(partsOf(part.base64), inner);
    return 'cut' in part && holdsParts(partsOf(part.of), inner);
  });
}

/** Whether the value recorded for the property `key` was not built from what `outputs` hold now. */
export function readsMovedSource(
  record: { maskedSources?: unknown },
  key: string,
  outputs: readonly MaskedSource[]
): boolean {
  const read = maskedSourcesOf(record).filter(
    ({ path }) => path[0] === 'properties' && path[1] === key
  );
  if (read.length === 0) return false;
  const recorded = read.map(({ source }) => partsOf(source));
  return outputs.some((source) => !recorded.some((held) => holdsParts(held, partsOf(source))));
}

type Records = Readonly<Record<string, ResourceState>>;

export interface ReadInputs {
  records: Records;
  /** What the parameters that bring a secret are built from. */
  parameters?: ReadonlyMap<string, MaskedSource>;
  /** Those of them that the template value reads. */
  names?: ReadonlySet<string>;
}

/** What a text that shows its references is built from, or `undefined` without their versions. */
export function referenceParts(
  value: string,
  provenance: Readonly<Record<string, ReferenceProvenance>> | undefined
): Parts | undefined {
  const parts: MaskedSource[] = [];
  let at = 0;
  for (const { start, end } of dynamicReferenceSpans(value)) {
    const ref = value.slice(start, end);
    const { versions, region } = provenance?.[ref] ?? {};
    if (versions?.length !== 1 || typeof versions[0] !== 'string') return undefined;
    parts.push(value.slice(at, start), {
      ref,
      version: versions[0],
      ...(region !== undefined && { region }),
    });
    at = end;
  }
  return partsOf([...parts, value.slice(at)]);
}

/** What the attribute is built from, or `undefined` where the record does not say or hides nothing. */
export function attributeParts(records: Records, target: string, name: string): Parts | undefined {
  const record = Object.hasOwn(records, target) ? records[target] : undefined;
  const attributes = record?.attributes;
  if (record === undefined || !attributes || !Object.hasOwn(attributes, name)) return undefined;
  const value: unknown = attributes[name];
  if (typeof value !== 'string') return undefined;
  if (value.includes(SECRET_MASK)) {
    const source = maskedSourcesOf(record).find(
      ({ path }) => path.length === 2 && path[0] === 'attributes' && path[1] === name
    )?.source;
    return source === undefined ? undefined : partsOf(source);
  }
  return referenceParts(value, record.referenceProvenance);
}

/** What each secret text in the property `key` is built from, where the record says. */
export function propertyParts(record: ResourceState, key: string): Parts[] {
  const out: Array<Parts | undefined> = maskedSourcesOf(record)
    .filter(({ path }) => path[0] === 'properties' && path[1] === key)
    .map(({ source }) => partsOf(source));
  const visit = (value: unknown): void => {
    if (typeof value === 'string') out.push(referenceParts(value, record.referenceProvenance));
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(visit);
  };
  visit(record.properties?.[key]);
  return out.filter((parts) => parts !== undefined).filter(holdsSecretPart);
}

export const holdsSecretPart = (parts: Parts): boolean => parts.some((part) => !isText(part));

function cutParts(parts: Parts, delimiter: string, index: number): Parts | undefined {
  // A secret is taken not to hold the delimiter: the deploy compares the value itself.
  const pieces: MaskedSource[][] = [[]];
  for (const part of parts) {
    if (!isText(part)) {
      pieces.at(-1)!.push(part);
      continue;
    }
    part.split(delimiter).forEach((text, at) => {
      if (at > 0) pieces.push([]);
      pieces.at(-1)!.push(text);
    });
  }
  return pieces[index] && partsOf(pieces[index]);
}

/** What the template value `node` gives, or `undefined` for one that only the resolver knows. */
export function builtParts(node: unknown, inputs: ReadInputs): Parts | undefined {
  if (typeof node === 'string') return node.includes('{{resolve:') ? undefined : partsOf(node);
  if (typeof node === 'number' || typeof node === 'boolean') return [String(node)];
  if (typeof node !== 'object' || node === null) return undefined;
  const name = dispatchedIntrinsicKeyOf(node);
  if (name === undefined) return undefined;
  const operand = (node as Record<string, unknown>)[name];
  if (name === 'Ref') {
    const source = inputs.parameters?.get(String(operand));
    return source === undefined ? undefined : partsOf(source);
  }
  if (name === 'Fn::GetAtt') {
    const read: Array<Parts | undefined> = [];
    eachAttributeRead(node, (target, attribute) => {
      read.push(
        attribute === undefined ? undefined : attributeParts(inputs.records, target, attribute)
      );
    });
    return read[0];
  }
  if (name === 'Fn::Base64') {
    const of = builtParts(operand, inputs);
    return of && [{ base64: [...of] }];
  }
  if (!Array.isArray(operand)) return undefined;
  const [first, second] = operand as unknown[];
  if (name === 'Fn::Join' && typeof first === 'string' && Array.isArray(second)) {
    const items = second.map((item) => builtParts(item, inputs));
    if (items.includes(undefined)) return undefined;
    return partsOf(items.flatMap((item, at) => (at === 0 ? [...item!] : [first, ...item!])));
  }
  if (
    name === 'Fn::Select' &&
    typeof second === 'object' &&
    second !== null &&
    dispatchedIntrinsicKeyOf(second) === 'Fn::Split'
  ) {
    const split = (second as Record<string, unknown>)['Fn::Split'];
    if (!Array.isArray(split) || typeof split[0] !== 'string' || split[0] === '') return undefined;
    const of = builtParts(split[1], inputs);
    if (of === undefined) return undefined;
    const inSecret = holdsSecretPart(of) && !of.some((p) => isText(p) && p.includes(split[0]));
    if (inSecret) return [{ cut: [split[0], Number(first)], of: [...of] }];
    return cutParts(of, split[0], Number(first));
  }
  return undefined;
}

/** Whether public text that `node` cuts from a secret attribute differs from the text recorded. */
function publicTextMoved(node: unknown, recorded: unknown, inputs: ReadInputs): boolean {
  if (typeof recorded === 'string') {
    if (recorded.includes(SECRET_MASK) || recorded.includes('{{resolve:')) return false;
    if (typeof node !== 'object' || node === null) return false;
    let hidden = [...(inputs.names ?? [])].some((name) => JSON.stringify(node).includes(name));
    eachAttributeRead(node, (target, attribute) => {
      const parts = attribute === undefined || attributeParts(inputs.records, target, attribute);
      hidden ||= typeof parts === 'object' && holdsSecretPart(parts);
    });
    if (!hidden) return false;
    const built = builtParts(node, inputs);
    return built !== undefined && !holdsSecretPart(built) && built.join('') !== recorded;
  }
  if (typeof node !== 'object' || node === null) return false;
  if (typeof recorded !== 'object' || recorded === null) return false;
  return Object.entries(node).some(
    ([key, item]) =>
      Object.hasOwn(recorded, key) &&
      publicTextMoved(item, (recorded as Record<string, unknown>)[key], inputs)
  );
}

/**
 * Whether the property `key` was built from another value than its template reads now, as after a
 * rollback whose handler returned other text around the same secret. Two masks look alike; what
 * they are built from does not.
 */
export function readsMovedInput(
  record: ResourceState,
  key: string,
  template: unknown,
  inputs: ReadInputs
): boolean {
  const read: MaskedSource[] = [...(inputs.names ?? [])].flatMap((name) => {
    const source = inputs.parameters?.get(name);
    return source === undefined ? [] : [source];
  });
  eachAttributeRead(template, (target, attribute) => {
    const parts = attribute && attributeParts(inputs.records, target, attribute);
    if (parts && holdsSecretPart(parts)) read.push([...parts]);
  });
  if (read.length === 0) return false;
  return (
    readsMovedSource(record, key, read) ||
    publicTextMoved(template, record.properties?.[key], inputs)
  );
}

/**
 * Whether a resource that a rollback put back returns another text around a secret than before the
 * deploy, as a handler that ran once more does. What was read from it earlier is out of date.
 */
export function returnsOtherText(
  ops: ReadonlyArray<{
    logicalId: string;
    changeType: string;
    previousState?: ResourceState | undefined;
  }>,
  records: Records
): boolean {
  return ops.some(({ logicalId, changeType, previousState }) => {
    if (changeType !== 'UPDATE' || previousState === undefined) return false;
    if (!Object.hasOwn(records, logicalId)) return false;
    const before = { [logicalId]: previousState };
    return Object.keys(records[logicalId]!.attributes ?? {}).some((name) => {
      const now = attributeParts(records, logicalId, name);
      const was = attributeParts(before, logicalId, name);
      if (now === undefined || was === undefined) return false;
      if (!holdsSecretPart(now) && !holdsSecretPart(was)) return false;
      return JSON.stringify(now) !== JSON.stringify(was);
    });
  });
}

/** What each parameter that a parent passed a secret in is built from, as this run knows it. */
export function parameterSourcesOf(
  values: Readonly<Record<string, unknown>>,
  inherited: RecordedSecretValues | undefined
): ReadonlyMap<string, MaskedSource> {
  const out = new Map<string, MaskedSource>();
  if (inherited === undefined) return out;
  for (const [name, value] of Object.entries(values)) {
    const source = typeof value === 'string' ? sourceOf(value, inherited) : undefined;
    if (source !== undefined && typeof source !== 'string') out.set(name, source);
  }
  return out;
}

/** The secrets that `source` is built from, each with its version. */
export function secretsRead(
  source: MaskedSource | Parts,
  into: Set<string> = new Set()
): Set<string> {
  if (typeof source === 'string') return into;
  if (Array.isArray(source)) {
    for (const part of source) secretsRead(part as MaskedSource, into);
    return into;
  }
  const node = source as Exclude<MaskedSource, string | readonly MaskedSource[]>;
  if ('base64' in node) return secretsRead(node.base64, into);
  if ('cut' in node) return secretsRead(node.of, into);
  return into.add(JSON.stringify([node.ref, node.version, node.region]));
}

/** The same from the records of the parent alone, for a diff, which reads no secret. */
export function passedSourcesOf(
  /** The `Parameters` of the row, with each `Fn::If` replaced by its taken arm. */
  values: unknown,
  inputs: ReadInputs
): ReadonlyMap<string, MaskedSource> {
  const out = new Map<string, MaskedSource>();
  if (values === null || typeof values !== 'object') return out;
  for (const [name, value] of Object.entries(values)) {
    const parts = builtParts(value, inputs);
    if (parts !== undefined && holdsSecretPart(parts)) out.set(name, [...parts]);
  }
  return out;
}
