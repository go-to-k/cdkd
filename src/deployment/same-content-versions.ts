import { OWNER_VERSION_ATTRS } from '../analyzer/diff-calculator/moved-attr-lifetime.js';
import type { ResourceState, SameContentVersion, StackState } from '../types/state.js';
import { keyOrderFreeJson } from './deploy-value-equality.js';
import { identityText, isUsableIdentityValue } from './recorded-identity-attributes.js';

type Bag = Record<string, unknown>;
type Records = Readonly<Record<string, ResourceState>>;

const isBag = (value: unknown): value is Bag =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const versionAttributesOf = (type: string): readonly string[] =>
  Object.hasOwn(OWNER_VERSION_ATTRS, type) ? OWNER_VERSION_ATTRS[type]! : [];

/** A record holds a dotted attribute flat, nested, or both. */
function recordedVersion(
  record: Pick<ResourceState, 'attributes'>,
  attribute: string
): string | undefined {
  const attributes: unknown = record.attributes;
  if (!isBag(attributes)) return undefined;
  let value: unknown;
  if (Object.hasOwn(attributes, attribute)) value = attributes[attribute];
  else {
    value = attribute
      .split('.')
      .reduce<unknown>(
        (at, key) => (isBag(at) && Object.hasOwn(at, key) ? at[key] : undefined),
        attributes
      );
  }
  const text = identityText(value);
  return isUsableIdentityValue(text) ? text : undefined;
}

/** The entry, only while it describes the attribute the record holds now. */
function entryOf(record: ResourceState, attribute: string): SameContentVersion | undefined {
  const all: unknown = record.sameContentVersions;
  if (!isBag(all) || !Object.hasOwn(all, attribute)) return undefined;
  const entry = all[attribute];
  if (!isBag(entry) || !Array.isArray(entry['earlier'])) return undefined;
  if (entry['current'] !== recordedVersion(record, attribute)) return undefined;
  if (!entry['earlier'].every((one) => typeof one === 'string' && one !== '')) return undefined;
  return entry as unknown as SameContentVersion;
}

export function withoutSameContentVersions(record: ResourceState): ResourceState {
  if (record.sameContentVersions === undefined) return record;
  const { sameContentVersions: _dropped, ...rest } = record;
  return rest;
}

function withEntries(
  record: ResourceState,
  entries: Record<string, SameContentVersion>
): ResourceState {
  const rest = withoutSameContentVersions(record);
  return Object.keys(entries).length === 0 ? rest : { ...rest, sameContentVersions: entries };
}

export interface RevertProof {
  /** The record as it was before the deploy that is reverted. */
  held: ResourceState;
  sent: Record<string, unknown> | undefined;
}

/**
 * Record that the version a revert minted has the content of the earlier one, only when what was
 * sent proves it. An empty `earlier` says that the version is not the content the record declares.
 */
export function withRevertedVersions(
  record: ResourceState,
  proof: RevertProof | undefined
): ResourceState {
  const attributes = versionAttributesOf(record.resourceType);
  if (
    attributes.length === 0 ||
    proof === undefined ||
    // Another copy's version numbers mean nothing here.
    proof.held.physicalId !== record.physicalId
  ) {
    return withoutSameContentVersions(record);
  }
  const { held, sent } = proof;
  const same = (properties: unknown): boolean =>
    sent !== undefined && keyOrderFreeJson(sent) === keyOrderFreeJson(properties);
  const settled = (held.unsettledProperties ?? []).length === 0;
  const entries: Record<string, SameContentVersion> = {};
  for (const attribute of attributes) {
    const now = recordedVersion(record, attribute);
    if (now === undefined) continue;
    const before = recordedVersion(held, attribute);
    const prior = entryOf(held, attribute);
    if (now === before) {
      if (prior !== undefined) entries[attribute] = prior;
    } else if (!same(record.properties)) {
      entries[attribute] = { current: now, earlier: [] };
    } else if (
      before !== undefined &&
      settled &&
      same(held.properties) &&
      prior?.earlier.length !== 0
    ) {
      const earlier = new Set([...(prior?.earlier ?? []), before]);
      earlier.delete(now);
      entries[attribute] = { current: now, earlier: [...earlier] };
    }
  }
  return withEntries(record, entries);
}

/**
 * A second update put earlier settings back: they come from the drift baseline, which an accepted
 * change may have moved, so a version it minted is claimed equal to none.
 */
export function withVersionsPutBack(
  record: ResourceState,
  reverted: ResourceState,
  complete: boolean
): ResourceState {
  const entries: Record<string, SameContentVersion> = {};
  for (const attribute of versionAttributesOf(record.resourceType)) {
    const now = recordedVersion(record, attribute);
    const prior = entryOf(reverted, attribute);
    if (now === undefined) continue;
    if (now === recordedVersion(reverted, attribute)) {
      if (prior !== undefined) entries[attribute] = prior;
    } else if (!complete || prior?.earlier.length === 0) {
      entries[attribute] = { current: now, earlier: [] };
    }
  }
  return withEntries(record, entries);
}

/** The entries of `previous` that still describe `next`, a later record of the same resource. */
export function carriedVersions(
  next: Pick<ResourceState, 'physicalId' | 'resourceType' | 'attributes'>,
  previous: ResourceState | undefined
): Pick<ResourceState, 'sameContentVersions'> {
  if (
    previous?.sameContentVersions === undefined ||
    previous.physicalId !== next.physicalId ||
    previous.resourceType !== next.resourceType
  ) {
    return {};
  }
  const entries: Record<string, SameContentVersion> = {};
  for (const attribute of versionAttributesOf(next.resourceType)) {
    const prior = entryOf(previous, attribute);
    if (prior !== undefined && prior.current === recordedVersion(next, attribute)) {
      entries[attribute] = prior;
    }
  }
  return Object.keys(entries).length === 0 ? {} : { sameContentVersions: entries };
}

/** Whether the update sent nothing but tags, an unsettled property being sent again. */
function sentOnlyTags(sent: Readonly<Bag>, previous: ResourceState): boolean {
  if ((previous.unsettledProperties ?? []).length > 0) return false;
  const before: Bag = previous.properties ?? {};
  return [...new Set([...Object.keys(sent), ...Object.keys(before)])].every(
    (key) => key === 'Tags' || keyOrderFreeJson(sent[key]) === keyOrderFreeJson(before[key])
  );
}

/**
 * `carriedVersions` after an in-place update. When more than tags was sent, an unmoved version can
 * be a stale read, so it may not be the content the record declares.
 */
export function versionsAfterUpdate(
  next: Pick<ResourceState, 'physicalId' | 'resourceType' | 'attributes'>,
  previous: ResourceState,
  sent: Readonly<Bag>
): Pick<ResourceState, 'sameContentVersions'> {
  if (sentOnlyTags(sent, previous)) return carriedVersions(next, previous);
  const entries: Record<string, SameContentVersion> = {};
  for (const attribute of versionAttributesOf(next.resourceType)) {
    const current = recordedVersion(next, attribute);
    if (current !== undefined && current === recordedVersion(previous, attribute)) {
      entries[attribute] = { current, earlier: [] };
    }
  }
  return Object.keys(entries).length === 0 ? {} : { sameContentVersions: entries };
}

/** Drop the earlier versions that no recorded reader and no output holds; `state` is only read. */
export function withoutUnheldVersions(
  resources: Record<string, ResourceState>,
  state: Pick<StackState, 'outputs'>
): Record<string, ResourceState> {
  let next = resources;
  for (const [logicalId, record] of Object.entries(resources)) {
    if (record?.sameContentVersions === undefined) continue;
    const held: unknown[] = [state.outputs];
    for (const reader of Object.values(resources)) {
      if (Array.isArray(reader?.dependencies) && reader.dependencies.includes(logicalId)) {
        held.push(reader.properties);
      }
    }
    const entries: Record<string, SameContentVersion> = {};
    for (const attribute of versionAttributesOf(record.resourceType)) {
      const entry = entryOf(record, attribute);
      if (entry === undefined) continue;
      const earlier = entry.earlier.filter((version) => holdsToken(held, version));
      if (entry.earlier.length === 0 || earlier.length > 0) {
        entries[attribute] = { current: entry.current, earlier };
      }
    }
    if (keyOrderFreeJson(entries) === keyOrderFreeJson(record.sameContentVersions)) continue;
    if (next === resources) next = { ...resources };
    next[logicalId] = withEntries(record, entries);
  }
  return next;
}

function holdsToken(value: unknown, token: string): boolean {
  if (Array.isArray(value)) return value.some((one) => holdsToken(one, token));
  if (isBag(value)) return Object.values(value).some((one) => holdsToken(one, token));
  const text = identityText(value);
  if (text === undefined) return false;
  const inWord = (char: string | undefined): boolean =>
    char !== undefined && /[A-Za-z0-9]/.test(char);
  for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, at + 1)) {
    if (!inWord(text[at - 1]) && !inWord(text[at + token.length])) return true;
  }
  return false;
}

/** By `<logicalId>.<attribute>`: the versions a reader may keep, or `unread` for any number. */
export type HeldVersionSources = ReadonlyMap<string, readonly string[] | 'unread'>;

const LAUNCH_TEMPLATE_TYPE = 'AWS::EC2::LaunchTemplate';
/** What the resolver serves when it could not read a launch template's number. */
const UNREAD_VERSION = /\$(?:Latest|Default)/;

/** Undefined for almost every stack, so its readers cost nothing. */
export function heldVersionSources(resources: Records): HeldVersionSources | undefined {
  let sources: Map<string, readonly string[] | 'unread'> | undefined;
  for (const [logicalId, record] of Object.entries(resources ?? {})) {
    if (!isBag(record)) continue;
    if (record.sameContentVersions !== undefined) {
      for (const attribute of versionAttributesOf(record.resourceType)) {
        const earlier = entryOf(record, attribute)?.earlier ?? [];
        if (earlier.length > 0) (sources ??= new Map()).set(`${logicalId}.${attribute}`, earlier);
      }
    }
    if (record.resourceType === LAUNCH_TEMPLATE_TYPE) {
      for (const attribute of ['LatestVersionNumber', 'DefaultVersionNumber']) {
        if (recordedVersion(record, attribute) === undefined) {
          (sources ??= new Map()).set(`${logicalId}.${attribute}`, 'unread');
        }
      }
    }
  }
  return sources;
}

const SUB_REFERENCE = /\$\{([^!${}][^${}]*)\}/g;

/** Rebuild `value`, giving `replace` every attribute reference as `<logicalId>.<attribute>`. */
function mapReferences(value: unknown, replace: (name: string) => string | undefined): unknown {
  if (Array.isArray(value)) return value.map((one) => mapReferences(one, replace));
  if (!isBag(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === 'Fn::GetAtt') {
    const arg = value['Fn::GetAtt'];
    const name =
      Array.isArray(arg) && arg.length === 2 && arg.every((part) => typeof part === 'string')
        ? arg.join('.')
        : arg;
    const replaced = typeof name === 'string' ? replace(name) : undefined;
    if (replaced !== undefined) return replaced;
  }
  if (keys.length === 1 && keys[0] === 'Fn::Sub') {
    const arg = value['Fn::Sub'];
    const [text, variables] = Array.isArray(arg) ? (arg as unknown[]) : [arg, undefined];
    if (typeof text === 'string') {
      const next = text.replace(SUB_REFERENCE, (whole, name: string) =>
        isBag(variables) && Object.hasOwn(variables, name) ? whole : (replace(name.trim()) ?? whole)
      );
      return {
        'Fn::Sub': Array.isArray(arg) ? [next, mapReferences(variables, replace)] : next,
      };
    }
  }
  const out = Object.create(null) as Bag;
  for (const key of keys) out[key] = mapReferences(value[key], replace);
  return { ...out };
}

/** `value` without the members that read none of `sources`, so nothing else is resolved again. */
function readingPart(value: unknown, sources: HeldVersionSources): unknown {
  if (!isBag(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && /^(?:Fn::|Ref$|Condition$)/.test(keys[0]!)) return value;
  return Object.fromEntries(
    keys
      .filter((key) => referencesIn(value[key], sources).size > 0)
      .map((key) => [key, readingPart(value[key], sources)])
  );
}

function referencesIn(value: unknown, sources: HeldVersionSources): Set<string> {
  const read = new Set<string>();
  mapReferences(value, (name) => {
    if (sources.has(name)) read.add(name);
    return undefined;
  });
  return read;
}

/** `now`, holding the recorded value at each leaf the earlier version explains. */
function mergeHeld(now: unknown, earlier: unknown, recorded: unknown): unknown {
  if (Array.isArray(now)) {
    if (!Array.isArray(earlier) || !Array.isArray(recorded)) return now;
    const next = now.map((one, i) => mergeHeld(one, earlier[i], recorded[i]));
    return next.some((one, i) => one !== now[i]) ? next : now;
  }
  if (isBag(now)) {
    if (!isBag(earlier) || !isBag(recorded)) return now;
    let next = now;
    for (const [key, one] of Object.entries(now)) {
      if (!Object.hasOwn(earlier, key) || !Object.hasOwn(recorded, key)) continue;
      const held = mergeHeld(one, earlier[key], recorded[key]);
      if (held !== one) next = { ...next, [key]: held };
    }
    return next;
  }
  const text = identityText(earlier);
  return text !== undefined && text !== identityText(now) && text === identityText(recorded)
    ? recorded
    : now;
}

const MAX_ATTEMPTS = 64;

function* assignmentsOf(
  options: ReadonlyArray<readonly [string, readonly string[]]>
): Generator<Map<string, string>> {
  const total = options.reduce((product, [, values]) => product * (values.length + 1), 1);
  for (let n = 1; n < Math.min(total, MAX_ATTEMPTS); n++) {
    const chosen = new Map<string, string>();
    let rest = n;
    for (const [name, values] of options) {
      const pick = rest % (values.length + 1);
      rest = Math.floor(rest / (values.length + 1));
      if (pick > 0) chosen.set(name, values[pick - 1]!);
    }
    yield chosen;
  }
}

/**
 * `resolved`, except that a leaf reading a reverted resource's version keeps the recorded value
 * when it is an earlier version with the same content. A literal version is never kept.
 */
export async function holdVersion(
  raw: unknown,
  resolved: unknown,
  recorded: unknown,
  sources: HeldVersionSources | undefined,
  resolve: (value: unknown) => Promise<unknown>
): Promise<unknown> {
  if (sources === undefined || recorded === undefined || resolved === undefined) return resolved;
  const read = referencesIn(raw, sources);
  if (read.size === 0) return resolved;
  const part = readingPart(raw, sources);
  const recordedText = keyOrderFreeJson(recorded);
  const unread = UNREAD_VERSION.test(keyOrderFreeJson(resolved) ?? '');
  const options = [...read].flatMap((name): Array<[string, readonly string[]]> => {
    const versions = sources.get(name)!;
    if (versions !== 'unread') return [[name, versions]];
    return unread ? [[name, numbersIn(recorded)]] : [];
  });
  let held: unknown = resolved;
  for (const chosen of assignmentsOf(options)) {
    if (keyOrderFreeJson(held) === recordedText) break;
    try {
      const earlier = await resolve(mapReferences(part, (name) => chosen.get(name)));
      held = mergeHeld(held, earlier, recorded);
    } catch {
      // Nothing is held from a value that cannot be resolved.
    }
  }
  return held;
}

function numbersIn(value: unknown, found = new Set<string>()): string[] {
  if (Array.isArray(value)) for (const one of value) numbersIn(one, found);
  else if (isBag(value)) for (const one of Object.values(value)) numbersIn(one, found);
  else {
    for (const number of (identityText(value) ?? '').match(/(?<![A-Za-z0-9])\d+(?![A-Za-z0-9])/g) ??
      []) {
      found.add(number);
    }
  }
  return [...found];
}

/** `holdVersion` over the members of a property bag. */
export async function holdVersions(
  raw: Readonly<Bag>,
  resolved: Bag,
  recorded: unknown,
  sources: HeldVersionSources | undefined,
  resolve: (value: unknown) => Promise<unknown>
): Promise<Bag> {
  if (sources === undefined || !isBag(recorded)) return resolved;
  let next = resolved;
  for (const key of Object.keys(resolved)) {
    if (!Object.hasOwn(raw, key) || !Object.hasOwn(recorded, key)) continue;
    const held = await holdVersion(raw[key], resolved[key], recorded[key], sources, resolve);
    if (held !== resolved[key]) next = { ...next, [key]: held };
  }
  return next;
}

const currentValues = new WeakMap<object, Bag>();

export function noteCurrentVersions(held: Bag, current: Bag): void {
  currentValues.set(held, current);
}

/** A replaced reader is a new resource, so it takes the producer's current version. */
export function takeCurrentVersions(properties: Bag): void {
  Object.assign(properties, currentValues.get(properties));
  currentValues.delete(properties);
}
