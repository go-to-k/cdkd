import type { ReferenceProvenance, ResourceState } from '../types/state.js';
import type { MaskedSource } from '../types/state/resource-state.js';
import { eachAttributeRead } from './nested-output-reads.js';
import { dispatchedIntrinsicKeyOf } from './secret-redaction/dispatched-intrinsic.js';
import {
  isRecordable,
  isWithheld,
  type MaskedReference,
  outputRecipeOf,
  sourceOf,
} from './secret-redaction/masked-sources.js';
import {
  comparableSourcesOf,
  maskedSourcesOf,
  sameText,
} from './secret-redaction/masked-sources/records.js';
import { crossStackSourceKey } from './secret-redaction/cross-stack.js';
import { SECRET_MASK, type RecordedSecretValues } from './secret-redaction/pairs.js';
import { nestedRowParametersByName } from './secret-redaction/nested-row-parameters.js';
import { isGivenNow } from './secret-redaction/reference-provenance.js';
import { dynamicReferenceSpans } from './secret-redaction/redact-path/reference-tokens.js';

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

function standsAt(outer: Parts, start: number, inner: Parts): boolean {
  if (start + inner.length > outer.length) return false;
  return inner.every((part, index) => {
    const other = outer[start + index]!;
    if (!isText(part) || !isText(other)) return JSON.stringify(part) === JSON.stringify(other);
    if (inner.length === 1) return other.includes(part);
    if (index === 0) return other.endsWith(part);
    return index === inner.length - 1 ? other.startsWith(part) : other === part;
  });
}

/** Whether `inner` stands in `outer`, at any depth. Its first and last text may go on in `outer`. */
export function holdsParts(outer: Parts, inner: Parts): boolean {
  if (outer.some((_, start) => standsAt(outer, start, inner))) return true;
  return outer.some((part) => {
    if (isText(part) || Array.isArray(part)) return false;
    if ('base64' in part) return holdsParts(partsOf(part.base64), inner);
    return 'cut' in part && holdsParts(partsOf(part.of), inner);
  });
}

/** `outer` with `next` in place of each `inner`, a recipe with a secret, that stands in it. */
export function withPartsReplaced(outer: Parts, inner: Parts, next: Parts): Parts {
  const inside = (of: MaskedSource): MaskedSource => [
    ...withPartsReplaced(partsOf(of), inner, next),
  ];
  const out: MaskedSource[] = [];
  for (let at = 0; at < outer.length;) {
    const part = outer[at]!;
    if (standsAt(outer, at, inner)) {
      const [first, last, end] = [inner[0], inner.at(-1), outer[at + inner.length - 1]];
      if (isText(first) && isText(part)) out.push(part.slice(0, part.length - first.length));
      out.push(...next);
      if (isText(last) && isText(end)) out.push(end.slice(last.length));
      at += inner.length;
      continue;
    }
    at++;
    if (hasKey(part, 'base64')) out.push({ base64: inside(part.base64) });
    else if (hasKey(part, 'cut')) out.push({ cut: part.cut, of: inside(part.of) });
    else out.push(part);
  }
  return partsOf(out);
}

/**
 * For a reference that the template of a stack above spells out: a parameter passes the value of
 * today, and a rotation alone sends nothing.
 */
const GIVEN_NOW = '';

function withReferences(
  source: MaskedSource,
  of: (reference: MaskedReference) => MaskedReference
): MaskedSource {
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) return source.map((part: MaskedSource) => withReferences(part, of));
  if ('base64' in source) return { base64: withReferences(source.base64, of) };
  if ('cut' in source) return { ...source, of: withReferences(source.of, of) };
  return 'ref' in source ? of(source as MaskedReference) : source;
}

type Records = Readonly<Record<string, ResourceState>>;

export interface ReadInputs {
  records: Records;
  /** What the parameters that bring a secret are built from. */
  parameters?: ReadonlyMap<string, MaskedSource>;
  /** Those of them that the template value reads. */
  names?: ReadonlySet<string>;
  /** Gives a reference the template spells out its version; without it such text is not built. */
  versionOf?: (ref: string) => ReferenceProvenance;
  /** What each read of another stack gives, by the text of its node. */
  outputs?: ReadonlyMap<string, readonly MaskedSource[]>;
  /** What a public node that only the resolver knows gives, by the text of the node. */
  texts?: ReadonlyMap<string, string>;
  /** For a comparison: which references of an output have no version of their own to compare. */
  marksGiven?: true;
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
    if (source !== undefined) return partsOf(source);
    if (value === SECRET_MASK || record.resourceType === 'AWS::CloudFormation::Stack') {
      return undefined;
    }
  }
  return referenceParts(value, record.referenceProvenance);
}

/** As `attributeParts`, for a value that a template reads. */
function readParts(inputs: ReadInputs, target: string, name: string): Parts | undefined {
  const parts = attributeParts(inputs.records, target, name);
  const record = inputs.records[target];
  if (!inputs.marksGiven || record?.resourceType !== 'AWS::CloudFormation::Stack') return parts;
  return parts?.map((part) =>
    withReferences(part, (reference) =>
      record.referenceProvenance?.[reference.ref]?.throughParameter === true
        ? { ...reference, version: GIVEN_NOW }
        : reference
    )
  );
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
  const written = writtenParts(node, inputs);
  return written && cutResult(written).parts;
}

/** Whether `node` gives another value than `held`, or `undefined` where only the resolver knows. */
export function templateMove(
  node: unknown,
  held: Parts,
  inputs: ReadInputs,
  cuts = false
): { move: PartsMove; now: Parts } | undefined {
  const now = writtenParts(node, inputs);
  return now && { move: partsMove(now, held, cuts), now };
}

/** The same with each cut of a text that holds a secret kept as a cut, as a record names it. */
export function writtenParts(node: unknown, inputs: ReadInputs): Parts | undefined {
  const parts = recordedParts(node, inputs);
  if (parts !== undefined || inputs.texts === undefined) return parts;
  const text = inputs.texts.get(JSON.stringify(node));
  return text === undefined ? undefined : partsOf(text);
}

/**
 * The public texts that `node` holds and the records do not give, for `ReadInputs.texts`. One that
 * `textOf` cannot tell is left out.
 */
export async function publicTextsIn(
  node: unknown,
  inputs: ReadInputs,
  textOf: (node: unknown) => Promise<string | undefined>
): Promise<ReadonlyMap<string, string>> {
  const texts = new Map<string, string>();
  const visit = async (at: unknown): Promise<void> => {
    if (typeof at !== 'object' || at === null || recordedParts(at, inputs) !== undefined) return;
    const name = dispatchedIntrinsicKeyOf(at);
    if (name !== undefined && !readsSecret(at, inputs)) {
      const text = await textOf(at);
      if (text !== undefined) {
        texts.set(JSON.stringify(at), text);
        return;
      }
    }
    const operand = name && (at as Record<string, unknown>)[name];
    const spelled = name === 'Fn::Sub' ? (Array.isArray(operand) ? operand[0] : operand) : '';
    for (const [, read] of String(spelled).matchAll(/\$\{([^!}][^}]*)\}/g)) {
      await visit(read!.includes('.') ? { 'Fn::GetAtt': read } : { Ref: read });
    }
    for (const item of Object.values(at)) await visit(item);
  };
  await visit(node);
  return texts;
}

function recordedParts(node: unknown, inputs: ReadInputs): Parts | undefined {
  if (typeof node === 'string') {
    if (!node.includes('{{resolve:')) return partsOf(node);
    if (inputs.versionOf === undefined) return undefined;
    const tokens = dynamicReferenceSpans(node).map(({ start, end }) => node.slice(start, end));
    // A reference put together from several texts is not seen here.
    if (tokens.reduce((rest, token) => rest.replace(token, ''), node).includes('{{resolve:')) {
      return undefined;
    }
    return referenceParts(
      node,
      Object.fromEntries(tokens.map((token) => [token, inputs.versionOf!(token)]))
    );
  }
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
      read.push(attribute === undefined ? undefined : readParts(inputs, target, attribute));
    });
    return read[0];
  }
  if (name === 'Fn::ImportValue' || name === 'Fn::GetStackOutput') {
    const read = inputs.outputs?.get(JSON.stringify(node));
    return read?.length === 1 ? partsOf(read[0]!) : undefined;
  }
  if (name === 'Fn::Base64') {
    const of = writtenParts(operand, inputs);
    return of && [{ base64: [...of] }];
  }
  if (name === 'Fn::Sub') return substitutedParts(operand, inputs);
  if (!Array.isArray(operand)) return undefined;
  const [first, second] = operand as unknown[];
  if (name === 'Fn::Join' && typeof first === 'string' && Array.isArray(second)) {
    const items = second.map((item) => writtenParts(item, inputs));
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
    const of = writtenParts(split[1], inputs);
    if (of === undefined) return undefined;
    const cut: MaskedSource = { cut: [split[0], Number(first)], of: [...of] };
    if (!holdsSecretPart(of)) return cutParts(of, split[0], Number(first));
    const text = cutResult(of).parts;
    const inSecret = !text.some((part) => isText(part) && part.includes(split[0] as string));
    return inSecret || cutParts(text, split[0], Number(first)) ? [cut] : undefined;
  }
  return undefined;
}

function substitutedParts(operand: unknown, inputs: ReadInputs): Parts | undefined {
  const [text, given]: unknown[] = Array.isArray(operand) ? operand : [operand];
  if (typeof text !== 'string') return undefined;
  const values = typeof given === 'object' && given !== null ? given : {};
  const items = text.split(/(\$\{[^}]+\})/).map((piece) => {
    const name = /^\$\{([^}]+)\}$/.exec(piece)?.[1];
    if (name === undefined) return writtenParts(piece, inputs);
    if (name.startsWith('!')) return partsOf(`\${${name.slice(1)}}`);
    if (Object.hasOwn(values, name)) {
      // allow-template-keyed-bag-read: guarded by hasOwn
      return writtenParts((values as Record<string, unknown>)[name], inputs);
    }
    const read = name.includes('.') ? { 'Fn::GetAtt': name } : { Ref: name };
    return writtenParts(read, inputs);
  });
  return items.includes(undefined) ? undefined : partsOf(items.flatMap((item) => [...item!]));
}

/** Whether public text that `node` cuts from a secret attribute differs from the text recorded. */
function publicTextMoved(node: unknown, recorded: unknown, inputs: ReadInputs): boolean {
  if (typeof recorded === 'string') {
    if (recorded === SECRET_MASK || recorded.includes('{{resolve:')) return false;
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

/** What each read of a secret in the template value `node` gives, where the records say. */
function secretReadsIn(node: unknown, inputs: ReadInputs): MaskedSource[] {
  const text = JSON.stringify(node) ?? '';
  const read = [...(inputs.names ?? [])].flatMap((name) => {
    const source = text.includes(name) ? inputs.parameters?.get(name) : undefined;
    return source === undefined ? [] : [source];
  });
  eachAttributeRead(node, (target, attribute) => {
    const parts = attribute && readParts(inputs, target, attribute);
    if (parts && holdsSecretPart(parts)) read.push([...parts]);
  });
  for (const other of crossStackNodes(node)) {
    read.push(...(inputs.outputs?.get(JSON.stringify(other)) ?? []));
  }
  return read;
}

/** Whether the records show a secret in anything that the template value `node` reads. */
export const readsSecret = (node: unknown, inputs: ReadInputs): boolean =>
  secretReadsIn(node, inputs).length > 0;

/**
 * For a template value that `builtParts` cannot build: whether each text with a secret that it reads
 * stands in the recipe `held`. One that does not has moved.
 */
export function holdsWhatIsRead(
  held: Parts,
  node: unknown,
  inputs: ReadInputs,
  settled: (source: MaskedSource) => MaskedSource = (source) => source
): boolean {
  return secretReadsIn(node, inputs).every((parts) => holdsParts(held, partsOf(settled(parts))));
}

type ReadVersion = readonly [ref: string, version?: string | null, region?: string | null];

const MAX_VERSION_CHOICES = 16;

/**
 * Each way to give every reference one of its recorded versions. After a rotation one text can hold
 * a secret twice: as another resource was sent it earlier, and as its own reference gave it.
 */
export function versionChoices(
  reads: readonly ReadVersion[]
): Array<(ref: string) => ReadVersion | undefined> {
  const byRef = new Map<string, ReadVersion[]>();
  for (const read of reads) byRef.set(read[0], [...(byRef.get(read[0]) ?? []), read]);
  let choices: Array<Map<string, ReadVersion>> = [new Map()];
  for (const [ref, versions] of byRef) {
    const next = choices.flatMap((choice) =>
      versions.map((version) => new Map([...choice, [ref, version]]))
    );
    choices = next.slice(0, MAX_VERSION_CHOICES);
  }
  return choices.map((choice) => (ref) => choice.get(ref));
}

/**
 * Whether what `template` builds, or else the secrets it reads, prove that the property `key` was
 * built from another value.
 */
function movedByTemplate(
  record: ResourceState,
  key: string,
  template: unknown,
  read: readonly MaskedSource[],
  inputs: ReadInputs
): boolean {
  const own = comparableSourcesOf(record).filter(
    ({ path }) => path[0] === 'properties' && path[1] === key
  );
  const refsOf = (secrets: ReadonlySet<string>): string[][] =>
    [...secrets].map((secret) => JSON.parse(secret) as string[]);
  const recorded = refsOf(secretsRead(own.map(({ source }) => source)));
  const choices = versionChoices(recorded as unknown as ReadVersion[]);
  const isMoved = (
    { path, source }: (typeof own)[number],
    spelled: (typeof choices)[number],
    given: (typeof choices)[number]
  ): boolean => {
    const versionOf = (token: string): ReferenceProvenance => {
      const [, version, region] = spelled(token) ?? [token, 'not read'];
      return { versions: [version!], ...(typeof region === 'string' && { region }) };
    };
    // Any version of a reference given now is the one recorded.
    const settled = (part: MaskedSource): MaskedSource =>
      withReferences(part, (reference) => {
        if (reference.version !== GIVEN_NOW) return reference;
        const held = given(reference.ref);
        return held === undefined || (held[2] ?? undefined) !== reference.region
          ? reference
          : { ...reference, version: held[1]! };
      });
    const parameters =
      inputs.parameters &&
      new Map([...inputs.parameters].map(([name, part]) => [name, settled(part)]));
    const node = valueAt(template, path.slice(2));
    const built = writtenParts(node, { ...inputs, ...(parameters && { parameters }), versionOf });
    if (built !== undefined) {
      return partsMove(built.map(settled), partsOf(source), splitsText(node)) !== 'same';
    }
    // Text that only the resolver knows, as a `Ref`: what is read from another record still has to
    // stand in the recipe, with the text around it.
    if (!holdsWhatIsRead(partsOf(source), node, inputs, settled)) return true;
    const reads = secretsRead(read.map(settled));
    const text = JSON.stringify(template);
    return refsOf(secretsRead(source)).some(
      (secret) => !reads.has(JSON.stringify(secret)) && !text.includes(secret[0]!)
    );
  };
  return own.some((entry) =>
    choices.every((spelled) => choices.every((given) => isMoved(entry, spelled, given)))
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
  given: ReadInputs
): boolean {
  const inputs: ReadInputs = { ...given, marksGiven: true };
  const read = secretReadsIn(template, inputs);
  if (read.length === 0) return false;
  return (
    movedByTemplate(record, key, template, read, inputs) ||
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
      // A mask without a recipe is not judged here: `hiddenMoves` marks what reads it.
      if (now === undefined || was === undefined) return false;
      if (!holdsSecretPart(now) && !holdsSecretPart(was)) return false;
      return JSON.stringify(now) !== JSON.stringify(was);
    });
  });
}

/** Each `Fn::ImportValue` and `Fn::GetStackOutput` in the template value. */
export function crossStackNodes(
  value: unknown,
  into: Record<string, unknown>[] = []
): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) crossStackNodes(item, into);
    return into;
  }
  if (value === null || typeof value !== 'object') return into;
  const keys = Object.keys(value);
  if (keys.length === 1 && (keys[0] === 'Fn::ImportValue' || keys[0] === 'Fn::GetStackOutput')) {
    into.push(value as Record<string, unknown>);
  }
  for (const item of Object.values(value)) crossStackNodes(item, into);
  return into;
}

const rewrittenParameters = new WeakMap<RecordedSecretValues, ReadonlySet<string>>();

/** The parameters whose stored form the update of the nested stack changes: not a rotation alone. */
export function noteRewrittenParameters(
  bag: RecordedSecretValues,
  recorded: unknown,
  desired: unknown,
  template: unknown
): void {
  const was = Object(recorded) as Record<string, unknown>;
  const written = nestedRowParametersByName(template) ?? {};
  const names = Object.entries(Object(desired) as Record<string, unknown>)
    .filter(([name, value]) => Object.hasOwn(was, name) && was[name] !== value)
    .map(([name]) => name)
    .filter((name) => {
      // How a read of another resource is stored may change by itself.
      let read = false;
      eachAttributeRead(written[name], () => (read = true));
      return !read;
    });
  rewrittenParameters.set(bag, new Set(names));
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
    if (source === undefined || typeof source === 'string') continue;
    out.set(
      name,
      withReferences(source, (reference) =>
        !rewrittenParameters.get(inherited)?.has(name) && isGivenNow(inherited, reference.ref)
          ? { ...reference, version: GIVEN_NOW }
          : reference
      )
    );
  }
  return out;
}

/**
 * The record with each recipe of a property written as its template writes it, where this run
 * proves that both give the text sent. A text can be found in several secrets and pieces, and the
 * next plan compares the template with what stands here.
 */
export function withRecipesAsWritten(
  record: ResourceState,
  records: Records,
  template: Readonly<Record<string, unknown>> | undefined,
  /** The properties as this run holds them, before they were masked. */
  sent: unknown,
  secrets: RecordedSecretValues
): ResourceState {
  const held = comparableSourcesOf(record);
  if (template === undefined || held.length === 0) return record;
  let changed = false;
  const maskedSources = held.map((entry) => {
    if (entry.path[0] !== 'properties') return entry;
    const read = [...secretsRead(entry.source)].map((one) => JSON.parse(one) as ReadVersion);
    const was = partsOf(entry.source);
    const node = valueAt(template, entry.path.slice(1));
    const outputs = new Map(
      crossStackNodes(node).flatMap((read): Array<[string, MaskedSource[]]> => {
        const recipe = outputRecipeOf(secrets, crossStackSourceKey(read));
        return recipe === undefined ? [] : [[JSON.stringify(read), [recipe]]];
      })
    );
    const text = valueAt(sent, entry.path.slice(1));
    if (typeof text !== 'string') return entry;
    for (const choice of versionChoices(read)) {
      const versionOf = (token: string): ReferenceProvenance => {
        const [, version, region] = choice(token) ?? [];
        return typeof version !== 'string'
          ? {}
          : { versions: [version], ...(typeof region === 'string' && { region }) };
      };
      const built = templateMove(node, was, { records, versionOf, outputs });
      if (built === undefined || JSON.stringify(built.now) === JSON.stringify(was)) return entry;
      const source: MaskedSource = built.now.length === 1 ? built.now[0]! : [...built.now];
      if (!holdsSecretPart(built.now)) continue;
      if (sameText(source, text) !== true && sameText(source, entry.source) !== true) continue;
      if (!isRecordable(source, secrets, true)) continue;
      changed = true;
      return { ...entry, source };
    }
    return entry;
  });
  return changed ? { ...record, maskedSources } : record;
}

/** What stands at `path`, or `undefined` below an intrinsic. */
function valueAt(value: unknown, path: readonly (string | number)[]): unknown {
  let node = value;
  for (const step of path) {
    const inside = typeof node === 'object' && node !== null ? node : {};
    node =
      dispatchedIntrinsicKeyOf(inside) || !Object.hasOwn(inside, step)
        ? undefined
        : (inside as Record<string | number, unknown>)[step];
  }
  return node;
}

/** `unknown`: the recipes cannot be compared, which is never taken as unmoved in silence. */
export type PartsMove = 'same' | 'moved' | 'unknown';

/**
 * Whether two recipes give one value. The same value can be written in more than one way (a
 * secret, its pieces with the delimiter between them, a cut of a longer text), so each cut whose
 * result the text around the secrets tells is compared by that result.
 */
export function partsMove(
  now: Parts,
  held: Parts,
  /** The template cuts the value itself: of a secret without the delimiter, a cut is the whole. */
  cuts = false
): PartsMove {
  if (JSON.stringify(now) === JSON.stringify(held)) return 'same';
  const [is, was] = [cutResult(now), cutResult(held)];
  const equal = JSON.stringify(is.parts) === JSON.stringify(was.parts);
  if (!equal && firstPiecesWhole(is.parts) === firstPiecesWhole(was.parts)) {
    const wanted = JSON.stringify(was.parts);
    const forms = cuts ? withFirstCutsLeftOut(is.parts) : [];
    return forms.some((form) => JSON.stringify(form) === wanted) ? 'same' : 'unknown';
  }
  const move = resultsMove(is.parts, was.parts, cuts);
  // A secret that holds the delimiter shifts the pieces after it.
  return move === 'same' && is.skipped !== was.skipped ? 'unknown' : move;
}

/** `parts` as text, each first piece written as the whole: it is, where the secret has no delimiter. */
function firstPiecesWhole(parts: Parts): string {
  const whole = (part: MaskedSource): MaskedSource => {
    if (hasKey(part, 'base64')) return { base64: partsOf(part.base64).map(whole) };
    if (!hasKey(part, 'cut')) return part;
    const of = partsOf(partsOf(part.of).map(whole));
    return part.cut[1] === 0 ? [...of] : { cut: part.cut, of: [...of] };
  };
  return JSON.stringify(partsOf(parts.map(whole)));
}

/** `parts` with none, some or all of its first cuts left out, as where the piece was all of it. */
function withFirstCutsLeftOut(parts: Parts): Parts[] {
  const each = (part: MaskedSource): MaskedSource[] => {
    if (hasKey(part, 'base64')) {
      return withFirstCutsLeftOut(partsOf(part.base64)).map((of) => ({ base64: [...of] }));
    }
    if (!hasKey(part, 'cut')) return [part];
    return withFirstCutsLeftOut(partsOf(part.of)).flatMap((of): MaskedSource[] => [
      { cut: part.cut, of: [...of] },
      ...(part.cut[1] === 0 ? [[...of]] : []),
    ]);
  };
  let found: MaskedSource[][] = [[]];
  for (const part of parts) {
    const forms = each(part);
    // More forms than any template needs: the rest counts as not known.
    if (found.length * forms.length > 256) return [parts];
    found = found.flatMap((before) => forms.map((form) => [...before, form]));
  }
  return found.map((form) => partsOf(form));
}

function resultsMove(now: Parts, held: Parts, cuts: boolean): PartsMove {
  if (JSON.stringify(now) === JSON.stringify(held)) return 'same';
  const [had, reads, whole] = [secretsRead(held), secretsRead(now), secretsRead(now.filter(sure))];
  if ([...had].some((read) => !reads.has(read))) return 'moved';
  // The text a record withholds may be a secret too short to name.
  const withheld = [...now, ...held].some(isWithheld);
  if (!withheld && [...whole].some((read) => !had.has(read))) return 'moved';
  if (now.length !== held.length) {
    return !withheld && !holdsCut(now) && !holdsCut(held) ? 'moved' : 'unknown';
  }
  let otherText = false;
  let undecided = false;
  now.forEach((part, at) => {
    const other = held[at]!;
    if (JSON.stringify(part) === JSON.stringify(other)) return;
    if (hasKey(part, 'withheld') || hasKey(other, 'withheld')) return;
    if (isText(part) && isText(other)) otherText = true;
    else if (hasKey(part, 'base64') && hasKey(other, 'base64')) {
      const inside = partsMove(partsOf(part.base64), partsOf(other.base64), cuts);
      otherText ||= inside === 'moved';
      undecided ||= inside === 'unknown';
    } else if (!holdsCut([part]) && !holdsCut([other])) otherText = true;
    else if (JSON.stringify(uncut(part)) !== JSON.stringify(uncut(other))) undecided = true;
    // The record names the whole secret where the piece sent was all of it.
    else if (!cuts || hasKey(other, 'cut')) otherText = true;
  });
  if (undecided) return 'unknown';
  return otherText ? 'moved' : 'same';
}

/** `parts` with each cut replaced by the piece it takes, where the text around the secrets tells. */
/** The text of a recipe that hides nothing, if no secret in it holds the delimiter of a cut. */
export function publicTextOf(source: MaskedSource): string | undefined {
  const { parts } = cutResult(partsOf(source));
  return parts.every(isText) ? parts.join('') : undefined;
}

function cutResult(parts: Parts): { parts: Parts; skipped: string } {
  // What stands before a piece that a secret may shift.
  const skipped: MaskedSource[] = [];
  const reduce = (part: MaskedSource): MaskedSource => {
    if (hasKey(part, 'base64')) {
      const of = partsOf(partsOf(part.base64).map(reduce));
      return holdsSecretPart(of)
        ? { base64: [...of] }
        : Buffer.from(of.join('')).toString('base64');
    }
    if (!hasKey(part, 'cut')) return part;
    const [delimiter, index] = part.cut;
    const of = partsOf(partsOf(part.of).map(reduce));
    const cut = { cut: part.cut, of: [...of] };
    if (of.some(isWithheld)) return cut;
    if (!of.some((piece) => isText(piece) && piece.includes(delimiter))) return cut;
    const piece = cutParts(of, delimiter, index);
    if (piece === undefined) return cut;
    const before = [...Array(index).keys()].map((at) => [...cutParts(of, delimiter, at)!]);
    const from = before.findIndex(holdsSecretPart);
    if (from >= 0) {
      // A secret shifts no text that stands before it, but may complete a longer delimiter with it.
      const [first, ...after] = before.slice(from);
      const shown = delimiter.length === 1 && isText(first![0]) ? 1 : 0;
      skipped.push([first!.slice(shown), ...after]);
    }
    return [...piece];
  };
  return { parts: partsOf(parts.map(reduce)), skipped: JSON.stringify(skipped) };
}

const hasKey = <K extends 'base64' | 'cut' | 'withheld'>(
  part: MaskedSource,
  key: K
): part is Extract<MaskedSource, Record<K, unknown>> =>
  !isText(part) && !Array.isArray(part) && key in part;

const holdsCut = (parts: Parts): boolean => JSON.stringify(parts).includes('"cut":');

/** What a cut is taken of; anything else stands for itself. */
const uncut = (part: MaskedSource): Parts => (hasKey(part, 'cut') ? partsOf(part.of) : [part]);

/** Whether the value surely holds each secret of `part`: a cut of a longer text may leave one out. */
const sure = (part: MaskedSource): boolean => !hasKey(part, 'cut') || partsOf(part.of).length === 1;

export const splitsText = (node: unknown): boolean =>
  (JSON.stringify(node) ?? '').includes('"Fn::Split"');

/** Whether a piece other than the first is taken: a text without the delimiter has none. */
export function cutsPastTheFirst(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const select = (node as Record<string, unknown>)['Fn::Select'];
  if (Array.isArray(select) && Number(select[0]) > 0 && splitsText(select[1])) return true;
  return Object.values(node).some(cutsPastTheFirst);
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
  if ('withheld' in node) return into;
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
    const parts = builtParts(value, { ...inputs, marksGiven: true });
    if (parts !== undefined && holdsSecretPart(parts)) out.set(name, [...parts]);
  }
  return out;
}
