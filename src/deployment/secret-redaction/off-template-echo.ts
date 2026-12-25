import { SECRET_MASK } from './pairs.js';
import { MIN_NEEDLE_LENGTH, isPlainObject } from './rules.js';
import { identityKeyFor } from './identity-keys.js';
import {
  canonicalCoordinates,
  isWhollyMask,
  maskAtCoordinates,
  noEchoLeavesOf,
  replaceAtCoordinates,
  valueAtCoordinate,
  type NoEchoCoordinate,
} from './noecho-leaves.js';
import { isMaskLeaf, mentionsMask, opensDynamicReferenceTo } from './recorded-secrecy.js';
import { dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import {
  isOffTemplateByProperties,
  maskedStringLeaves,
  removedKeyOf,
  type PriorSecretRecord,
} from './removed-secret-keys.js';
import { RENDERED_DEFINITION_KEYS } from './redact-path/definition.js';
import {
  isRenderedElsewhere,
  maskRenderedDefinition,
  newlyMasked,
  provenDefinitionHashOf,
  type DefinitionEvidence,
  type MaskedDefinition,
} from './rendered-definition.js';
import { isMarkedTree, markedDocumentOf, placedDocument, spellsEach } from './reshaped-document.js';
import { priorUnderKeysOf } from '../../provisioning/readback-key-aliases.js';

const isRenderedKey = ([key]: NoEchoCoordinate): boolean =>
  RENDERED_DEFINITION_KEYS.has(String(key));

export interface OffTemplateEchoRecord {
  resourceType?: unknown;
  properties?: Record<string, unknown>;
  observedProperties?: Record<string, unknown>;
  physicalId?: unknown;
  noEchoLeaves?: unknown;
  observedMaskedLeaves?: unknown;
  provenDefinitionHash?: string;
}

export type SecretReferenceTest = (token: string) => boolean;

/**
 * A plain `ssm` token surviving in persisted properties names a SecureString, so it is secret
 * unless proven public.
 */
export function secretReferenceTest(provenPublic?: ProvenPublicValue): SecretReferenceTest {
  return (token) =>
    opensDynamicReferenceTo(token, 'ssm-secure') ||
    opensDynamicReferenceTo(token, 'secretsmanager') ||
    (opensDynamicReferenceTo(token, 'ssm') && provenPublic?.(token) === undefined);
}

export type ProvenPublicValue = (token: string) => string | undefined;

export function observedMaskedLeavesOf(record: {
  observedMaskedLeaves?: unknown;
}): NoEchoCoordinate[] | undefined {
  return noEchoLeavesOf({ noEchoLeaves: record.observedMaskedLeaves });
}

export function withoutObservedMaskedLeaves(
  observed: Record<string, unknown>,
  record: { observedMaskedLeaves?: unknown }
): Record<string, unknown> {
  const leaves = observedMaskedLeavesOf(record) ?? [];
  if (leaves.length === 0) return observed;
  return replaceAtCoordinates(
    observed,
    leaves.map((coordinate) => ({ coordinate, value: null }))
  );
}

export function plaintextFor(recorded: string, readback: unknown): string | undefined {
  if (typeof readback !== 'string' || readback === recorded || mentionsMask(readback)) {
    return undefined;
  }
  const tokens = dynamicReferenceTokens(recorded);
  if (tokens.length === 1) {
    const at = recorded.indexOf(tokens[0]!);
    const prefix = recorded.slice(0, at);
    const suffix = recorded.slice(at + tokens[0]!.length);
    if (
      readback.length >= prefix.length + suffix.length &&
      readback.startsWith(prefix) &&
      readback.endsWith(suffix)
    ) {
      return readback.slice(prefix.length, readback.length - suffix.length);
    }
    return undefined;
  }
  return tokens.length > 1 ? readback : undefined;
}

export function secretReferenceLeaves(
  bag: unknown,
  isSecretReference: SecretReferenceTest
): Array<{ coordinate: (string | number)[]; text: string }> {
  const out: Array<{ coordinate: (string | number)[]; text: string }> = [];
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (typeof node === 'string') {
      if (dynamicReferenceTokens(node).some((token) => isSecretReference(token))) {
        out.push({ coordinate: path, text: node });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, [...path, i]));
      return;
    }
    if (isPlainObject(node)) {
      for (const [key, value] of Object.entries(node)) walk(value, [...path, key]);
    }
  };
  walk(bag, []);
  return out;
}

export function corroborates(
  live: unknown,
  recorded: unknown,
  isSecretReference: SecretReferenceTest
): boolean {
  if (typeof recorded === 'string') {
    if (mentionsMask(recorded)) return true;
    if (dynamicReferenceTokens(recorded).some((token) => isSecretReference(token))) {
      return typeof live === 'string';
    }
    return live === recorded;
  }
  if (Array.isArray(recorded)) {
    return (
      Array.isArray(live) &&
      live.length === recorded.length &&
      recorded.every((item, i) => corroborates(live[i], item, isSecretReference))
    );
  }
  if (isPlainObject(recorded)) {
    return (
      isPlainObject(live) &&
      Object.entries(recorded).every(
        ([key, value]) =>
          Object.hasOwn(live, key) && corroborates(live[key], value, isSecretReference)
      )
    );
  }
  return live === recorded;
}

/**
 * Positional pairing needs every element to corroborate, else a reorder hands over another item's
 * public value.
 */
export function listPairing(
  live: readonly unknown[],
  recorded: readonly unknown[],
  isSecretReference: SecretReferenceTest
): ((recordedIndex: number) => number | undefined) | undefined {
  const key = identityKeyFor(live, recorded);
  if (key !== undefined) {
    // NaN and object identities keep the linear `===` scan: a Map key would match NaN to itself,
    // which `===` never does.
    let firstIndex: Map<unknown, number> | undefined;
    return (index) => {
      const element = recorded[index];
      if (!isPlainObject(element)) return undefined;
      const wanted = element[key];
      if (typeof wanted === 'object' || Number.isNaN(wanted)) {
        const found = live.findIndex((item) => isPlainObject(item) && item[key] === wanted);
        return found < 0 ? undefined : found;
      }
      if (firstIndex === undefined) {
        firstIndex = new Map();
        live.forEach((item, i) => {
          if (isPlainObject(item) && !firstIndex!.has(item[key])) firstIndex!.set(item[key], i);
        });
      }
      return firstIndex.get(wanted);
    };
  }
  if (
    live.length === recorded.length &&
    recorded.every((item, i) => corroborates(live[i], item, isSecretReference))
  ) {
    return (index) => index;
  }
  return undefined;
}

function readbackValueAt(
  readback: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): unknown {
  let live = readback;
  let recorded = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live) || !Array.isArray(recorded)) return undefined;
      const index = listPairing(live, recorded, isSecretReference)?.(segment);
      if (index === undefined) return undefined;
      live = live[index];
      recorded = recorded[segment];
      continue;
    }
    if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return undefined;
    live = live[segment];
    recorded = isPlainObject(recorded) ? recorded[segment] : undefined;
  }
  return live;
}

function readbackPathOf(
  readback: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): (string | number)[] | undefined {
  const path: (string | number)[] = [];
  let live = readback;
  let recorded = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live) || !Array.isArray(recorded)) return undefined;
      const index = listPairing(live, recorded, isSecretReference)?.(segment);
      if (index === undefined) return undefined;
      path.push(index);
      live = live[index];
      recorded = recorded[segment];
      continue;
    }
    if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return undefined;
    path.push(segment);
    live = live[segment];
    recorded = isPlainObject(recorded) ? recorded[segment] : undefined;
  }
  return path;
}

function offTemplateEchoes(
  observed: Record<string, unknown>,
  properties: Record<string, unknown>,
  needles: readonly string[],
  exact: ReadonlySet<string>,
  isSecretReference: SecretReferenceTest
): (string | number)[][] {
  const hits: (string | number)[][] = [];
  const walk = (
    node: unknown,
    source: unknown,
    path: (string | number)[],
    offTemplate: boolean
  ): void => {
    if (typeof node === 'string') {
      if (offTemplate && (exact.has(node) || needles.some((needle) => node.includes(needle)))) {
        hits.push(path);
      }
      return;
    }
    if (Array.isArray(node)) {
      if (offTemplate) {
        node.forEach((item, i) => walk(item, undefined, [...path, i], true));
        return;
      }
      if (!Array.isArray(source)) return;
      const pairing = listPairing(node, source, isSecretReference);
      if (pairing === undefined) return;
      source.forEach((item, i) => {
        const index = pairing(i);
        if (index !== undefined) walk(node[index], item, [...path, index], false);
      });
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const absent = isPlainObject(source) && !Object.hasOwn(source, key);
      walk(
        value,
        isPlainObject(source) ? source[key] : undefined,
        [...path, key],
        offTemplate || absent
      );
    }
  };
  walk(observed, properties, [], false);
  return hits;
}

/**
 * `coordinate` holds READBACK indices: enter template lists through listPairing, never by bare
 * index.
 */
function isOffTemplate(
  observed: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): boolean {
  let live = observed;
  let source = properties;
  for (const [depth, segment] of coordinate.entries()) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live)) return false;
      if (!Array.isArray(source)) return isPlainObject(source);
      const pairing = listPairing(live, source, isSecretReference);
      if (pairing === undefined) {
        const rest = coordinate.slice(depth + 1);
        const leaf = valueAtCoordinate(live[segment], rest);
        return (
          leaf === undefined ||
          !source.some((item) => spellsAll(valueAtCoordinate(item, rest), leaf))
        );
      }
      const recordedIndex = source.findIndex((_, i) => pairing(i) === segment);
      if (recordedIndex < 0) return true;
      live = live[segment];
      source = source[recordedIndex];
      continue;
    }
    if (!isPlainObject(source)) return false;
    if (!Object.hasOwn(source, segment)) return true;
    live = isPlainObject(live) ? live[segment] : undefined;
    source = source[segment];
  }
  return false;
}

/** `coordinate` holds the indices of `bag`, whose own leaf stands in a list that cannot be paired. */
function declaredValueAt(
  bag: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): unknown {
  let live = bag;
  let source = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live) || !Array.isArray(source)) return undefined;
      const pairing = listPairing(live, source, isSecretReference);
      if (pairing === undefined) return valueAtCoordinate(bag, coordinate);
      source = source[source.findIndex((_, i) => pairing(i) === segment)];
      live = live[segment];
      continue;
    }
    live = isPlainObject(live) ? live[segment] : undefined;
    source = isPlainObject(source) ? source[segment] : undefined;
  }
  return source;
}

/** The properties that hold a document as text with a secret reference inside. */
export function documentKeysOf(
  properties: Record<string, unknown>,
  isSecretReference: SecretReferenceTest
): Set<string> {
  return new Set(
    secretReferenceLeaves(properties, isSecretReference)
      .filter(
        ({ coordinate: [key], text }) =>
          !RENDERED_DEFINITION_KEYS.has(String(key)) &&
          isMarkedTree(markedDocumentOf(text, isSecretReference))
      )
      .map(({ coordinate: [key] }) => String(key))
  );
}

/** The properties `live` holds as a tree where the record holds a text with a secret. */
export function treesOfTexts(
  properties: Record<string, unknown>,
  live: Record<string, unknown>,
  isSecretReference: SecretReferenceTest
): Set<string> {
  const documents = documentKeysOf(properties, isSecretReference);
  for (const [key, value] of Object.entries(live)) {
    if (value !== null && typeof value === 'object' && isMaskLeaf(properties[key])) {
      documents.add(key);
    }
  }
  return documents;
}

/** As `maskRenderedDefinition`, also for a document the service reads back in another form. */
export function maskReadbackDocuments(
  bag: Record<string, unknown>,
  properties: Record<string, unknown>,
  evidence: DefinitionEvidence
): MaskedDefinition {
  const definition = maskRenderedDefinition(bag, properties, evidence);
  const { isSecretReference, sent, secretTexts, isEditable } = evidence;
  const hidden: (string | number)[][] = [];
  let out = definition.bag;
  const put = (at: readonly (string | number)[], next: unknown): void => {
    const held = valueAtCoordinate(out, at);
    if (next === held) return;
    // Unsent, a mask below the property would read as drift, not as an incomplete snapshot.
    const isWhole = sent === undefined && isMaskLeaf(next);
    out = replaceAtCoordinates(out, [
      { coordinate: isWhole ? at.slice(0, 1) : [...at], value: next },
    ]);
    if (sent !== undefined) {
      hidden.push(...newlyMasked(held, next, at).map((path) => [...path]));
    }
  };
  /** The place of the text or number that holds a declared object, if one does. */
  const textAbove = (coordinate: NoEchoCoordinate): (string | number)[] | undefined => {
    for (let depth = 1; depth < coordinate.length; depth++) {
      const at = readbackPathOf(out, properties, coordinate.slice(0, depth), isSecretReference);
      if (at === undefined) return undefined;
      if (typeof valueAtCoordinate(out, at) === 'string') return at;
    }
    return undefined;
  };
  const isDefinitionKey = ([key]: NoEchoCoordinate): boolean =>
    isRenderedKey([key!]) && isRenderedElsewhere(properties);
  const references = secretReferenceLeaves(properties, isSecretReference);
  for (const { coordinate, text } of references) {
    if (isDefinitionKey(coordinate)) continue;
    const above = textAbove(coordinate);
    if (above !== undefined) {
      const held = valueAtCoordinate(out, above) as string;
      const tokens = references
        .filter(({ coordinate: own }) => above.every((segment, i) => own[i] === segment))
        .flatMap((leaf) => dynamicReferenceTokens(leaf.text).filter(isSecretReference));
      if (!isMaskLeaf(held) && !spellsEach(tokens, held)) put(above, SECRET_MASK);
      continue;
    }
    const at = readbackPathOf(out, properties, coordinate, isSecretReference);
    const raw = valueAtCoordinate(sent, coordinate);
    const own = {
      isSecretReference,
      sent: typeof raw === 'string' && raw !== text ? raw : undefined,
      secretTexts,
      isEditable,
    };
    if (at !== undefined) {
      put(at, placedDocument(text, valueAtCoordinate(out, at), own));
      continue;
    }
    if (!isMarkedTree(markedDocumentOf(text, isSecretReference))) continue;
    // Nothing names the item, so each one that may hold the document is taken for it.
    for (const place of possiblePathsOf(out, properties, coordinate, isSecretReference, true)) {
      const held = valueAtCoordinate(out, place);
      if (held !== null && typeof held === 'object') put(place, placedDocument(text, held, own));
    }
  }
  for (const coordinate of maskedStringLeaves(properties, isMaskLeaf)) {
    const above = isDefinitionKey(coordinate) ? undefined : textAbove(coordinate);
    if (above !== undefined) put(above, SECRET_MASK);
  }
  return { ...definition, bag: out, hidden: [...definition.hidden, ...hidden] };
}

export interface OffTemplateEchoInput {
  readonly bag: Record<string, unknown>;
  readonly readback?: Record<string, unknown>;
  readonly properties: Record<string, unknown>;
  readonly resolvedProperties?: Record<string, unknown>;
  readonly noEchoLeaves?: unknown;
  readonly sourceProperties?: Record<string, unknown> | undefined;
  readonly secretTexts?: readonly string[] | undefined;
  readonly provenDefinitionHash?: string | undefined;
  readonly isEditable?: boolean | undefined;
  readonly physicalId?: unknown;
  readonly previous?: unknown;
  readonly publicTokens?: ReadonlySet<string> | undefined;
  readonly provenPublic?: ProvenPublicValue | undefined;
  readonly prior?: readonly PriorSecretRecord[] | undefined;
  /** An import: AWS may still hold what the template replaced or dropped. */
  readonly unsent?: boolean;
}

/** Whether an identity key names every list item on the way. */
function isKeyed(live: unknown, source: unknown, coordinate: NoEchoCoordinate): boolean {
  return coordinate.every((segment, i) => {
    if (typeof segment !== 'number') return true;
    const list = valueAtCoordinate(source, coordinate.slice(0, i));
    const at = readbackPathOf(live, source, coordinate.slice(0, i), () => false);
    const held = at && valueAtCoordinate(live, at);
    return Array.isArray(list) && Array.isArray(held) && identityKeyFor(held, list) !== undefined;
  });
}

/** What stands beside the one token of `text`: all that `plaintextFor` reads of it. */
function textAround(text: string | undefined): string {
  const tokens = text === undefined ? [] : dynamicReferenceTokens(text);
  if (text === undefined || tokens.length !== 1) return JSON.stringify([text]);
  const at = text.indexOf(tokens[0]!);
  return JSON.stringify([text.slice(0, at), text.slice(at + tokens[0]!.length)]);
}

/** Whether `declared` spells everything `live` holds, as AWS may omit a default. */
function spellsAll(declared: unknown, live: unknown): boolean {
  if (Array.isArray(live)) {
    return (
      Array.isArray(declared) && live.every((item) => declared.some((own) => spellsAll(own, item)))
    );
  }
  if (isPlainObject(live)) {
    return (
      isPlainObject(declared) &&
      // An emptied block proves nothing: a later read may return what AWS held in it.
      (Object.keys(live).length > 0 || Object.keys(declared).length === 0) &&
      Object.entries(live).every(
        ([key, value]) => Object.hasOwn(declared, key) && spellsAll(declared[key], value)
      )
    );
  }
  return declared === live;
}

/** How many items of the list `coordinate` enters last declare its member. */
function declaredCount(properties: unknown, coordinate: NoEchoCoordinate): number {
  const listed = coordinate.findLastIndex((segment) => typeof segment === 'number');
  const list = valueAtCoordinate(properties, coordinate.slice(0, listed));
  const member = coordinate.slice(listed + 1);
  return Array.isArray(list)
    ? list.filter((item) => valueAtCoordinate(item, member) !== undefined).length
    : 0;
}

/** Whether AWS may still hold a value other than the declared one, as no write sent that. */
function mayBeUnsent(
  { prior = [], unsent }: Pick<OffTemplateEchoInput, 'prior' | 'unsent'>,
  properties: Record<string, unknown>,
  coordinate: NoEchoCoordinate
): boolean {
  if (unsent || prior.length === 0) return true;
  const top = JSON.stringify(properties[String(coordinate[0])]);
  return prior.some(
    (record) => JSON.stringify(valueAtCoordinate(record.properties, coordinate.slice(0, 1))) === top
  );
}

/**
 * Echoes are searched in the raw readback too: a mask that `observedMaskedLeaves` does not name is
 * phantom drift.
 */
export function maskOffTemplateEchoes(input: OffTemplateEchoInput): {
  bag: Record<string, unknown>;
  leaves: (string | number)[][];
  isDefinitionProven: boolean;
  isDefinitionAsSent: boolean;
} {
  const { properties, publicTokens } = input;
  const readback = input.readback ?? input.bag;
  const resolved = input.resolvedProperties ?? properties;
  const physicalId = typeof input.physicalId === 'string' ? input.physicalId : '';
  const isSecretReference = secretReferenceTest(input.provenPublic);
  const definition = maskReadbackDocuments(input.bag, properties, {
    isSecretReference,
    sent: input.resolvedProperties,
    source: input.sourceProperties,
    secretTexts: input.secretTexts,
    proof: input.provenDefinitionHash,
    isEditable: input.isEditable,
  });
  const { bag } = definition;
  const needles = new Set<string>();
  const exact = new Set<string>();
  // `whole: false`: a readback value differing from the held plaintext is often an AWS placeholder
  // that would over-mask as a whole leaf.
  const learn = (value: unknown, whole = true): void => {
    if (typeof value !== 'string' || value === '') return;
    if (mentionsMask(value)) return;
    if (publicTokens?.has(value) === true) return;
    if (value.length < MIN_NEEDLE_LENGTH || physicalId.includes(value)) {
      if (whole) exact.add(value);
    } else needles.add(value);
  };
  const corroborated = (live: unknown, held: unknown): boolean =>
    typeof held !== 'string' || mentionsMask(held) || held === live;
  const learnMasked = (coordinates: readonly NoEchoCoordinate[]): void => {
    for (const coordinate of coordinates) {
      const live = readbackValueAt(readback, resolved, coordinate, isSecretReference);
      const held = valueAtCoordinate(resolved, coordinate);
      learn(live, corroborated(live, held));
      learn(held);
    }
  };
  learnMasked(noEchoLeavesOf({ noEchoLeaves: input.noEchoLeaves }) ?? []);
  for (const { coordinate, text } of secretReferenceLeaves(properties, isSecretReference)) {
    const live = plaintextFor(
      text,
      readbackValueAt(readback, properties, coordinate, isSecretReference)
    );
    const held = plaintextFor(text, valueAtCoordinate(resolved, coordinate));
    learn(live, held === undefined || held === live);
    learn(held);
  }
  const provenPublic = input.provenPublic;
  if (provenPublic !== undefined) {
    const proven = (token: string): boolean =>
      opensDynamicReferenceTo(token, 'ssm') && provenPublic(token) !== undefined;
    for (const { coordinate, text } of secretReferenceLeaves(properties, proven)) {
      const tokens = dynamicReferenceTokens(text);
      if (tokens.length !== 1) continue;
      const live = plaintextFor(
        text,
        readbackValueAt(readback, properties, coordinate, isSecretReference)
      );
      if (live !== provenPublic(tokens[0]!)) learn(live);
    }
  }
  // AWS may keep a removed key's value (keep-on-removal updates send nothing), and nothing else
  // names that position.
  const removedHits: (string | number)[][] = [];
  const unread: NoEchoCoordinate[] = [];
  const differsFromTemplate = (at: NoEchoCoordinate): boolean => {
    const leaf = valueAtCoordinate(bag, at);
    return (
      typeof leaf === 'string' &&
      dynamicReferenceTokens(leaf).length === 0 &&
      declaredValueAt(bag, properties, at, isSecretReference) !== leaf
    );
  };
  const holdsSecret = (value: unknown): boolean =>
    maskedStringLeaves(value, mentionsMask).length > 0 ||
    secretReferenceLeaves({ value }, isSecretReference).length > 0;
  const offTemplateOnly = (coordinates: (string | number)[][]): (string | number)[][] =>
    coordinates.filter((at) => isOffTemplate(bag, properties, at, isSecretReference));
  const unidentified = (from: unknown, coordinate: NoEchoCoordinate): (string | number)[][] =>
    possiblePathsOf(readback, from, coordinate, isSecretReference, true);
  // One answer for every item of a list that cannot be paired, or a long one costs its cube.
  const placesByMember = new Map<string, (string | number)[][]>();
  const learnedAt = new Map<object, Set<string>>();
  const hitOnce = (
    kind: string,
    coordinate: NoEchoCoordinate,
    find: () => (string | number)[][]
  ): (string | number)[][] => {
    const listed = coordinate.findLastIndex((segment) => typeof segment === 'number');
    const member = coordinate.map((segment, i) => (i === listed ? null : segment));
    const key = JSON.stringify([kind, ...member]);
    let places = placesByMember.get(key);
    if (places === undefined) {
      places = find();
      placesByMember.set(key, places);
      removedHits.push(...places);
    }
    return places;
  };
  const placesOf = (removed: NoEchoCoordinate): (string | number)[][] =>
    hitOnce('removed', removed, () => {
      const present = unidentified(properties, removed).filter(
        (place) => valueAtCoordinate(readback, place) !== undefined
      );
      const isHeldBesides = present.length > declaredCount(properties, removed);
      return input.unsent || isHeldBesides ? offTemplateOnly(present) : [];
    });
  // Only under these keys can the bag show that a removed value was secret.
  let keysRewritten: ReadonlySet<unknown> | undefined;
  const rewrittenKeys = (): ReadonlySet<unknown> =>
    (keysRewritten ??= new Set(
      offTemplateOnly([
        ...maskedStringLeaves(bag, mentionsMask).map((at) => [...at]),
        ...secretReferenceLeaves(bag, isSecretReference).map(({ coordinate }) => [...coordinate]),
      ]).map(([top]) => top)
    ));
  for (const [generation, prior] of (input.prior ?? []).entries()) {
    const priorProperties = prior.properties;
    if (!isPlainObject(priorProperties)) continue;
    const positions: Array<{ coordinate: NoEchoCoordinate; text?: string }> = [
      ...secretReferenceLeaves(priorProperties, isSecretReference),
      ...maskedStringLeaves(priorProperties, mentionsMask).map((coordinate) => ({ coordinate })),
      ...(noEchoLeavesOf(prior) ?? []).map((coordinate) => ({ coordinate })),
    ];
    for (const { coordinate, text } of positions) {
      const removal = removedKeyOf(coordinate, priorProperties, properties, input.unsent);
      if (removal === undefined) {
        if (input.unsent !== true) continue;
        const held = readbackPathOf(readback, priorProperties, coordinate, isSecretReference);
        if (held && differsFromTemplate(held)) {
          removedHits.push(held);
          const leaf = valueAtCoordinate(readback, held);
          learn(text === undefined ? leaf : plaintextFor(text, leaf));
        }
        continue;
      }
      if (removal === 'dropped-item') {
        // The template no longer orders it, so the earlier one locates what AWS still holds.
        const held = readbackPathOf(readback, priorProperties, coordinate, isSecretReference);
        // A deploy sent the list, so a place known by position only holds what it sent.
        const isSure = input.unsent || isKeyed(readback, priorProperties, coordinate);
        const learnAt = (place: NoEchoCoordinate): void => {
          const leaf = valueAtCoordinate(readback, place);
          learn(text === undefined ? leaf : plaintextFor(text, leaf));
        };
        if (held && isSure) {
          const hits = offTemplateOnly([held]);
          removedHits.push(...hits);
          hits.forEach(learnAt);
        } else if (input.unsent) {
          const hits = hitOnce(`dropped ${generation}`, coordinate, () =>
            offTemplateOnly(unidentified(priorProperties, coordinate))
          );
          const learned = learnedAt.get(hits) ?? new Set<string>();
          learnedAt.set(hits, learned);
          const around = textAround(text);
          if (!learned.has(around)) {
            learned.add(around);
            hits.forEach(learnAt);
          }
        }
        continue;
      }
      const at = readbackPathOf(readback, properties, removal.removed, isSecretReference);
      if (at === undefined) {
        const places = placesOf(removal.removed);
        if (places.length === 0) unread.push(removal.removed);
        continue;
      }
      removedHits.push(at);
      const leaf = readbackValueAt(
        valueAtCoordinate(readback, at),
        valueAtCoordinate(
          priorProperties,
          coordinate.slice(0, coordinate.length - removal.rest.length)
        ),
        removal.rest,
        isSecretReference
      );
      learn(text === undefined ? leaf : plaintextFor(text, leaf));
    }
    // A prior holding RESOLVED values spells no reference; a leaf this write's scan rewrote is the
    // evidence it was secret.
    for (const coordinate of rewrittenKeys().size > 0
      ? maskedStringLeaves(priorProperties, () => true)
      : []) {
      const top = coordinate[0];
      if (!rewrittenKeys().has(top)) continue;
      if (
        typeof top === 'string' &&
        Object.hasOwn(properties, top) &&
        JSON.stringify(properties[top]) === JSON.stringify(priorProperties[top])
      ) {
        continue;
      }
      const removal = removedKeyOf(coordinate, priorProperties, properties, input.unsent);
      if (removal === undefined) continue;
      const dropped = removal === 'dropped-item';
      const at = readbackPathOf(
        readback,
        dropped ? priorProperties : properties,
        dropped ? coordinate : removal.removed,
        isSecretReference
      );
      const named = dropped ? coordinate : removal.removed;
      const rewrittenOf = (places: (string | number)[][]): (string | number)[][] =>
        places.filter((place) => holdsSecret(valueAtCoordinate(bag, place)));
      if (at) {
        const rewritten = rewrittenOf([at]);
        removedHits.push(...(dropped ? offTemplateOnly(rewritten) : rewritten));
      } else {
        hitOnce(`rewritten ${dropped} ${generation}`, named, () =>
          offTemplateOnly(rewrittenOf(unidentified(dropped ? priorProperties : properties, named)))
        );
      }
    }
  }
  const isNamedWithout = ((): ((leaf: unknown) => boolean) => {
    const [inside, whole] = [[...needles], new Set(exact)];
    return (leaf) =>
      typeof leaf === 'string' &&
      (whole.has(leaf) || inside.some((needle) => leaf.includes(needle)));
  })();
  // A value derived from a secret, such as one part of a split, is recorded as the mask only.
  learnMasked(maskedStringLeaves(properties, isMaskLeaf));
  const found =
    needles.size === 0 && exact.size === 0
      ? []
      : offTemplateEchoes(readback, properties, [...needles], exact, isSecretReference);
  const hits = [
    ...found.filter((coordinate) => {
      const leaf = valueAtCoordinate(bag, coordinate);
      if (leaf === undefined) return false;
      if (
        isRenderedKey(coordinate) &&
        isMaskLeaf(leaf) &&
        !isNamedWithout(valueAtCoordinate(readback, coordinate))
      ) {
        return false;
      }
      return !(
        typeof leaf === 'string' &&
        !mentionsMask(leaf) &&
        dynamicReferenceTokens(leaf).length > 0
      );
    }),
    // Name removed keys even if the scan rewrote them: the next pass resolves nothing, so only the
    // name keeps them masked.
    ...removedHits.filter((coordinate) => valueAtCoordinate(bag, coordinate) !== undefined),
    ...definition.hidden,
  ];
  const masked = hits.length === 0 ? bag : maskAtCoordinates(bag, hits);
  // Recorded entries never lapse on a changed leaf: nothing proves AWS dropped the secret, and its
  // needle may be gone.
  const previous = [
    ...(observedMaskedLeavesOf({ observedMaskedLeaves: input.previous }) ?? []),
    ...(input.prior ?? []).flatMap((prior) => leavesInOrderOf(bag, prior, isSecretReference)),
  ];
  const holdsMaskAbove = (coordinate: NoEchoCoordinate): boolean =>
    coordinate.some((_, i) => isWhollyMask(valueAtCoordinate(masked, coordinate.slice(0, i + 1))));
  // Keep entries the bag does not show: a bag not re-read is no evidence AWS stopped holding the
  // value.
  const shown = (coordinate: NoEchoCoordinate): boolean =>
    valueAtCoordinate(masked, coordinate) !== undefined || holdsMaskAbove(coordinate);
  const isKept = (at: NoEchoCoordinate): boolean =>
    isOffTemplate(masked, properties, at, isSecretReference) ||
    (mayBeUnsent(input, properties, at) && differsFromTemplate(at));
  const kept = [...previous, ...unread].flatMap((coordinate): NoEchoCoordinate[] => {
    if (isRenderedKey(coordinate) && isRenderedElsewhere(properties)) {
      const isHidden = shown(coordinate) && holdsMaskAbove(coordinate);
      if (isHidden || definition.isSettled) return isHidden ? [coordinate] : [];
    }
    if (!shown(coordinate)) {
      return isOffTemplateByProperties(properties, coordinate) ? [coordinate] : [];
    }
    if (isKept(coordinate)) return [coordinate];
    // The template declares the block again, and AWS may still hold the secret beside its members.
    return maskedStringLeaves(valueAtCoordinate(masked, coordinate), () => true)
      .map((below) => [...coordinate, ...below])
      .filter(isKept);
  });
  const remasked = maskAtCoordinates(
    masked,
    kept.filter((coordinate) => shown(coordinate) && !holdsMaskAbove(coordinate))
  );
  return {
    bag: remasked,
    leaves: canonicalCoordinates([...kept, ...hits]),
    isDefinitionProven: definition.isProven,
    isDefinitionAsSent: definition.isAsSent,
  };
}

/** Without a readback keep the positions, else the next writer has nothing to find a kept value by. */
function positionsWithoutReadback(
  properties: Record<string, unknown>,
  previous: unknown,
  prior: readonly PriorSecretRecord[],
  unsent: boolean
): (string | number)[][] {
  const isSecretReference = secretReferenceTest();
  const isStillSecret = (value: unknown): boolean =>
    maskedStringLeaves(value, mentionsMask).length > 0 ||
    secretReferenceLeaves({ value }, isSecretReference).length > 0;
  const out: NoEchoCoordinate[] = [
    ...(observedMaskedLeavesOf({ observedMaskedLeaves: previous }) ?? []),
    ...prior.flatMap((record) => leavesInOrderOf(properties, record, isSecretReference)),
  ].filter(
    (coordinate) =>
      isOffTemplateByProperties(properties, coordinate) ||
      mayBeUnsent({ prior, unsent }, properties, coordinate)
  );
  for (const record of prior) {
    if (!isPlainObject(record.properties)) continue;
    for (const coordinate of [
      ...secretReferenceLeaves(record.properties, isSecretReference).map((leaf) => leaf.coordinate),
      ...maskedStringLeaves(record.properties, mentionsMask),
      ...(noEchoLeavesOf(record) ?? []),
    ]) {
      const removal = removedKeyOf(coordinate, record.properties, properties, unsent);
      if (removal === undefined) {
        const at = readbackPathOf(properties, record.properties, coordinate, isSecretReference);
        const now = at && valueAtCoordinate(properties, at);
        if (unsent && now !== undefined && !isStillSecret(now)) out.push(at!);
        continue;
      }
      out.push(removal === 'dropped-item' ? coordinate : removal.removed);
    }
  }
  return canonicalCoordinates(out);
}

/** As `readbackPathOf`, for a leaf `bag` does not show below its list item. */
function lastItemPathOf(
  bag: unknown,
  ordered: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): (string | number)[] | undefined {
  const listed = coordinate.findLastIndex((segment) => typeof segment === 'number');
  const item = readbackPathOf(bag, ordered, coordinate.slice(0, listed + 1), isSecretReference);
  return item && [...item, ...coordinate.slice(listed + 1)];
}

/**
 * Every place `coordinate` can mean, as its item may be one `source` lacks at any level. With
 * `complete`, `source` held every item, so only a list that cannot be paired leaves it open.
 */
function possiblePathsOf(
  live: unknown,
  source: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest,
  complete = false
): (string | number)[][] {
  const [segment, ...rest] = coordinate;
  if (segment === undefined) return [[]];
  const below = (at: string | number, node: unknown, from: unknown): (string | number)[][] =>
    possiblePathsOf(node, from, rest, isSecretReference, complete).map((path) => [at, ...path]);
  if (typeof segment === 'string') {
    if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return [[...coordinate]];
    return below(segment, live[segment], isPlainObject(source) ? source[segment] : undefined);
  }
  if (!Array.isArray(live)) return [];
  const recorded: readonly unknown[] = Array.isArray(source) ? source : [];
  const pairing = listPairing(live, recorded, isSecretReference);
  const own = pairing?.(segment);
  if (complete && pairing && own === undefined) return [];
  const declared = new Set(pairing && recorded.map((_, i) => pairing(i)));
  return live.flatMap((item, i) =>
    i === own
      ? below(i, item, recorded[segment])
      : declared.has(i) || (complete && pairing)
        ? []
        : below(i, item, undefined)
  );
}

/**
 * The record's masked positions in the list order of `bag`, its next snapshot. Kept without a
 * snapshot, a position is in template or in AWS order, or in an item the template dropped: each is
 * named.
 */
export function leavesInOrderOf(
  bag: unknown,
  record: {
    readonly properties?: unknown;
    readonly observedProperties?: unknown;
    readonly observedMaskedLeaves?: unknown;
  },
  isSecretReference: SecretReferenceTest = secretReferenceTest()
): (string | number)[][] {
  const snapshot = record.observedProperties;
  const ordered = snapshot ?? record.properties ?? {};
  return (observedMaskedLeavesOf(record) ?? []).flatMap((coordinate) => {
    const item = readbackPathOf(bag, ordered, coordinate, isSecretReference);
    if (snapshot === undefined) {
      return [[...coordinate], ...possiblePathsOf(bag, ordered, coordinate, isSecretReference)];
    }
    const known = item ?? lastItemPathOf(bag, ordered, coordinate, isSecretReference);
    if (known) return [known];
    const open = possiblePathsOf(bag, ordered, coordinate, isSecretReference, true);
    return open.length > 0 ? open : [[...coordinate]];
  });
}

function holdsDocument(properties: Record<string, unknown>): boolean {
  return (
    isRenderedElsewhere(properties) || documentKeysOf(properties, secretReferenceTest()).size > 0
  );
}

/** For a save that writes records back as read: none keeps a definition an older version saved. */
export function withDefinitionsMasked<R extends OffTemplateEchoRecord>(
  resources: Record<string, R>
): Record<string, R> {
  return Object.fromEntries(
    Object.entries(resources).map(([id, record]) => [
      id,
      record.observedProperties !== undefined && holdsDocument(record.properties ?? {})
        ? withOffTemplateEchoesMasked(record, {})
        : record,
    ])
  );
}

export function withOffTemplateEchoesMasked<R extends OffTemplateEchoRecord>(
  record: R,
  raw: {
    readonly properties?: Record<string, unknown>;
    readonly readback?: Record<string, unknown>;
    readonly source?: Record<string, unknown> | undefined;
    readonly secretTexts?: readonly string[] | undefined;
    readonly isEditable?: boolean;
  },
  publicTokens?: ReadonlySet<string>,
  earlier: readonly PriorSecretRecord[] = [],
  unsent = false
): R {
  const observed = record.observedProperties;
  const prior = earlier.map((generation) =>
    priorUnderKeysOf(record.resourceType, record.properties, generation)
  );
  if (observed === undefined) {
    const positions = positionsWithoutReadback(
      record.properties ?? {},
      record.observedMaskedLeaves,
      prior,
      unsent
    );
    if (JSON.stringify(positions) === JSON.stringify(observedMaskedLeavesOf(record) ?? [])) {
      if (positions.length > 0 || record.observedMaskedLeaves === undefined) return record;
    }
    const next = { ...record };
    if (positions.length > 0) next.observedMaskedLeaves = positions;
    else delete next.observedMaskedLeaves;
    return next;
  }
  const { bag, leaves, isDefinitionProven, isDefinitionAsSent } = maskOffTemplateEchoes({
    bag: observed,
    ...(raw.readback !== undefined && { readback: raw.readback }),
    properties: record.properties ?? {},
    ...(raw.properties !== undefined && { resolvedProperties: raw.properties }),
    noEchoLeaves: record.noEchoLeaves,
    sourceProperties: raw.source,
    secretTexts: raw.secretTexts,
    isEditable: raw.isEditable ?? unsent,
    provenDefinitionHash: record.provenDefinitionHash,
    physicalId: record.physicalId,
    previous: record.observedMaskedLeaves,
    publicTokens,
    prior,
    unsent,
  });
  const previous = JSON.stringify(observedMaskedLeavesOf(record) ?? []);
  const proof = isDefinitionProven ? provenDefinitionHashOf(bag, isDefinitionAsSent) : undefined;
  if (
    bag === observed &&
    JSON.stringify(leaves) === previous &&
    proof === record.provenDefinitionHash
  ) {
    if (leaves.length === 0 && record.observedMaskedLeaves !== undefined) {
      const next = { ...record };
      delete next.observedMaskedLeaves;
      return next;
    }
    return record;
  }
  const next = { ...record, observedProperties: bag };
  if (leaves.length > 0) next.observedMaskedLeaves = leaves;
  else delete next.observedMaskedLeaves;
  if (proof !== undefined) next.provenDefinitionHash = proof;
  else delete next.provenDefinitionHash;
  return next;
}
