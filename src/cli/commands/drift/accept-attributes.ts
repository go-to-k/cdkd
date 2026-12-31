import { isDeepStrictEqual } from 'node:util';
import type { ReplacementRulesRegistry } from '../../../analyzer/replacement-rules.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../provisioning/create-only-snapshot.generated.js';
import { isStatefulRecreateTargetForReplace } from '../../../provisioning/stateful-types.js';
import { importableOutputKeys, type ResourceState, type StackState } from '../../../types/state.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { noEchoAttributeNamesOf } from '../../../deployment/deploy-engine/noecho.js';
import { defineOwnKey, ownValue } from '../../../utils/own-keys.js';
import { declaredNamesFor } from '../../../deployment/deploy-engine/update-replace/declared-name.js';
import {
  ownEntry,
  REVERSE_REPLACEMENT_NAME_KEYS,
} from '../../../deployment/replacement-name-holder/name-keys.js';
import { getAtPath, setAtPath } from './accept.js';

const isScalar = (value: unknown): value is string | number | boolean =>
  ['string', 'number', 'boolean'].includes(typeof value);

/** An attribute can hold a number or boolean property as text. */
const sameValue = (attribute: unknown, property: unknown): boolean =>
  isScalar(attribute) && isScalar(property)
    ? String(attribute) === String(property)
    : isDeepStrictEqual(attribute, property);

/** Databases and caches return the declared port under other names too. */
const PORT_PROPERTIES: ReadonlySet<string> = new Set(['Port', 'DBPort']);
const PORT_ATTRIBUTE = /^(?:Port|PortAsString|.*End[Pp]oint\.Port)$/;

/** Where attribute `name` repeats the property at `path`: the property's path, and the place inside. */
function mirrorOf(
  name: string,
  path: readonly string[]
): { at: readonly string[]; inside: readonly string[] } | undefined {
  const joined = path.join('.');
  if (name === joined || (PORT_PROPERTIES.has(joined) && PORT_ATTRIBUTE.test(name))) {
    return { at: path, inside: [] };
  }
  if (name.startsWith(`${joined}.`)) {
    return { at: [...path, ...name.slice(joined.length + 1).split('.')], inside: [] };
  }
  for (let length = 1; length < path.length; length++) {
    if (path.slice(0, length).join('.') === name) return { at: path, inside: path.slice(length) };
  }
  return undefined;
}

export interface AcceptedAttributes {
  record: ResourceState;
  /** Attributes left at the old value, as `mustKeep` asked. */
  kept: string[];
}

/**
 * `Fn::GetAtt` reads `attributes`, so an attribute that mirrored an accepted property takes the
 * accepted value. Values come from the redacted baseline only, and a masked one is left alone.
 */
export function withAcceptedAttributes(
  record: ResourceState,
  previous: ResourceState,
  acceptedPaths: readonly (readonly string[])[],
  mustKeep: (oldValue: unknown, newValue: unknown) => boolean = () => false
): AcceptedAttributes {
  const recorded = record.attributes;
  if (recorded === undefined || record.observedProperties === undefined)
    return { record, kept: [] };
  const declaredSecret = new Set(noEchoAttributeNamesOf(record) ?? []);
  const attributes = { ...recorded };
  const kept = new Set<string>();
  let changed = false;
  for (const name of Object.keys(recorded)) {
    if ([...declaredSecret].some((own) => name === own || name.startsWith(`${own}.`))) continue;
    for (const path of acceptedPaths) {
      const mirror = mirrorOf(name, path);
      if (mirror === undefined) continue;
      const { at, inside } = mirror;
      const whole = ownValue(attributes, name);
      const held = getAtPath(whole, inside);
      const value = getAtPath(record.observedProperties, at);
      if ([held, value].some((v) => holdsMaskLeaf(v) || valueMentionsDynamicReference(v))) continue;
      const mirrored = [previous.observedProperties, previous.properties].some((bag) => {
        const before = getAtPath(bag, at);
        if (before !== undefined) return sameValue(held, before);
        // A member added outside cdkd: the attribute repeats the block it was added to.
        const block = getAtPath(bag, at.slice(0, -1));
        return (
          held === undefined &&
          inside.length > 0 &&
          block !== undefined &&
          sameValue(getAtPath(ownValue(recorded, name), inside.slice(0, -1)), block)
        );
      });
      if (!mirrored || sameValue(held, value)) continue;
      if (held !== undefined && mustKeep(held, value)) {
        kept.add(name);
        continue;
      }
      const next =
        typeof held === 'string' && isScalar(value) ? String(value) : structuredClone(value);
      if (inside.length > 0) {
        const copy = structuredClone(whole) as Record<string, unknown>;
        setAtPath(copy, inside, next);
        defineOwnKey(attributes, name, copy);
      } else if (next === undefined) delete attributes[name];
      else defineOwnKey(attributes, name, next);
      changed = true;
    }
  }
  return { record: changed ? { ...record, attributes } : record, kept: [...kept] };
}

function leavesOf(value: unknown): string[] {
  if (isScalar(value)) return value === '' ? [] : [String(value)];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(leavesOf) : [];
}

/** The last part of an id: a name, or what a new version changes. */
const endOf = (id: string): string | undefined => id.split(/[^A-Za-z0-9_.-]+/).pop();

const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * What a reader could hold of a value: the whole, or a part `Fn::Split` cuts, which has one of its
 * words. A part that did not change counts too, for no record says where a reader cut.
 */
interface Texts {
  readonly wholes: readonly string[];
  readonly words: ReadonlySet<string>;
}

/** A masked value may hold any text. */
const mayHold = (value: unknown, { wholes, words }: Texts): boolean =>
  holdsMaskLeaf(value) ||
  leavesOf(value).some(
    (leaf) =>
      wholes.some((whole) => leaf.includes(whole)) || wordsOf(leaf).some((word) => words.has(word))
  );

/** A nested stack's parameter can reach any property of the child, so it counts. */
function canReplace(rules: ReplacementRulesRegistry, type: string, property: string): boolean {
  if (type === 'AWS::CloudFormation::Stack') return property === 'Parameters';
  if (rules.isClassified(type, property)) return rules.canReplace(type, property);
  return CREATE_ONLY_PATHS_SNAPSHOT.get(type)?.some((path) => path[0] === property) === true;
}

/**
 * Whether passing a new value of `logicalId` on could replace a resource that holds data or keeps
 * its name, or change an output another stack reads: a deploy refuses each, and the template asked
 * for none.
 */
export function readersThatKeep(
  state: Pick<StackState, 'resources' | 'outputs' | 'exportNames' | 'parentStack'>,
  logicalId: string,
  rules: ReplacementRulesRegistry
): (oldValue: unknown, newValue: unknown) => boolean {
  const { resources } = state;
  const outputs = Object.entries(state.outputs ?? {});
  const importable = new Set(importableOutputKeys(state));
  const readByOthers = outputs
    .filter(([name]) => state.parentStack !== undefined || importable.has(name))
    .map(([, value]) => value);
  const reaches = (from: string, texts: Texts, replaced: Set<string>): boolean => {
    if (texts.wholes.length === 0) return false;
    if (readByOthers.some((value) => mayHold(value, texts))) return true;
    return [...dependentsOf(resources, from)].some((id) => {
      if (replaced.has(id)) return false;
      const { resourceType, physicalId, properties, observedProperties, attributes } =
        resources[id]!;
      const own = Object.entries(properties ?? {});
      const isReplaced = own.some(
        ([key, value]) => canReplace(rules, resourceType, key) && mayHold(value, texts)
      );
      if (!isReplaced) return false;
      replaced.add(id);
      // A replacement under a name that stays is refused: the old resource holds it.
      const isNamed =
        [
          ...declaredNamesFor(resourceType).map(({ name }) => name),
          ...(ownEntry(REVERSE_REPLACEMENT_NAME_KEYS, resourceType)?.name ?? []),
        ].some((path) => getAtPath(properties, path) !== undefined) ||
        own.some(([, value]) => value === physicalId || value === endOf(physicalId ?? ''));
      // Its replacement gets a new id, which its own readers take whole or cut the end from.
      const ids = leavesOf([physicalId, attributes]);
      const next = {
        wholes: ids.flatMap((one) => [one, ...(endOf(one) ? [endOf(one)!] : [])]),
        words: new Set(ids.flatMap((one) => wordsOf(one).slice(-1))),
      };
      return (
        isNamed ||
        resourceType === 'AWS::CloudFormation::Stack' ||
        isStatefulRecreateTargetForReplace(resourceType, properties, observedProperties) !== null ||
        reaches(id, next, replaced)
      );
    });
  };
  return (oldValue, newValue) => {
    const now = leavesOf(newValue);
    const wholes = leavesOf(oldValue).filter((leaf, at) => leaf !== now[at]);
    const texts = { wholes, words: new Set(wholes.flatMap(wordsOf)) };
    return reaches(logicalId, texts, new Set([logicalId]));
  };
}

/** The resources that depend on `logicalId`, directly or through others. */
function dependentsOf(
  resources: Readonly<Record<string, ResourceState>>,
  logicalId: string
): ReadonlySet<string> {
  const found = new Set([logicalId]);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const [id, { dependencies }] of Object.entries(resources)) {
      if (Array.isArray(dependencies) && dependencies.some((d) => found.has(d))) found.add(id);
    }
  }
  found.delete(logicalId);
  return found;
}
