import { priorUnderKeysOf } from '../../provisioning/readback-key-aliases.js';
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
import {
  type SecretReferenceTest,
  secretReferenceTest,
  type ProvenPublicValue,
  plaintextFor,
  secretReferenceLeaves,
  listPairing,
  readbackValueAt,
  readbackPathOf,
  possiblePathsOf,
} from './off-template-echo/pairing.js';
import {
  isRenderedKey,
  documentProofOf,
  withDocumentsMasked,
} from './off-template-echo/readback-documents.js';
import { isMaskLeaf, mentionsMask, opensDynamicReferenceTo } from './recorded-secrecy.js';
import { dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import {
  isOffTemplateByProperties,
  maskedStringLeaves,
  removedKeyOf,
  type PriorSecretRecord,
} from './removed-secret-keys.js';
import {
  clearSecretsIn,
  movedSecretTest,
  listedSecretsIn,
  propertiesWithMovedSecrets,
  recordedProperty,
  type MovedSecretTest,
} from './moved-secret.js';
import { RENDERED_DEFINITION_KEYS } from './redact-path/definition.js';
import {
  isRenderedElsewhere,
  maskRenderedDefinition,
  provenDefinitionHashOf,
  type DefinitionEvidence,
} from './rendered-definition.js';
import { MIN_NEEDLE_LENGTH, isPlainObject } from './rules.js';
export {
  secretReferenceTest,
  plaintextFor,
  secretReferenceLeaves,
  corroborates,
  listPairing,
  type SecretReferenceTest,
  type ProvenPublicValue,
} from './off-template-echo/pairing.js';
export {
  documentKeysOf,
  documentProofOf,
  treesOfTexts,
  withDocumentsMasked,
  withDocumentsParsed,
} from './off-template-echo/readback-documents.js';

export interface OffTemplateEchoRecord {
  resourceType?: unknown;
  properties?: Record<string, unknown>;
  observedProperties?: Record<string, unknown>;
  physicalId?: unknown;
  noEchoLeaves?: unknown;
  observedMaskedLeaves?: unknown;
  provenDefinitionHash?: string;
}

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
export function isOffTemplate(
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
      if (pairing === undefined) {
        // A mask is what no item declares, or its entry would not have been recorded.
        const own = valueAtCoordinate(bag, coordinate);
        return isMaskLeaf(own) ? undefined : own;
      }
      source = source[source.findIndex((_, i) => pairing(i) === segment)];
      live = live[segment];
      continue;
    }
    live = isPlainObject(live) ? live[segment] : undefined;
    source = isPlainObject(source) ? source[segment] : undefined;
  }
  return source;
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
  /** For a fresh readback that no write of this run explains: the snapshot it replaces. */
  readonly moved?: {
    readonly snapshot: Record<string, unknown> | undefined;
    readonly neverRead: ReadonlyArray<readonly string[]>;
    readonly maskedLeaves?: unknown;
    readonly resolved?: Record<string, unknown> | undefined;
    readonly provenPublic?: ProvenPublicValue | undefined;
    /** The bag is that snapshot with some changes, each checked before. */
    readonly isAccepted?: boolean;
  };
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
export function maskOffTemplateEchoes(given: OffTemplateEchoInput): {
  bag: Record<string, unknown>;
  leaves: (string | number)[][];
  /** The properties left as recorded, as they may show a secret that left its place. */
  kept: string[];
  /** Those with a text in a list that is masked, as the template does not declare it. */
  filled: string[];
  isDefinitionProven: boolean;
  isDefinitionAsSent: boolean;
} {
  const input = withMovedSnapshotMasked(given);
  const { properties, publicTokens } = input;
  const readback = input.readback ?? input.bag;
  const resolved = input.resolvedProperties ?? properties;
  const physicalId = typeof input.physicalId === 'string' ? input.physicalId : '';
  const isSecretReference = secretReferenceTest(input.provenPublic);
  const evidence: DefinitionEvidence = {
    isSecretReference,
    sent: input.resolvedProperties,
    source: input.sourceProperties,
    readback: input.readback,
    secretTexts: input.secretTexts,
    proof: input.provenDefinitionHash,
    isEditable: input.isEditable,
    isStored: input.readback === undefined && input.resolvedProperties === undefined,
  };
  const hiddenDocuments: (readonly (string | number)[])[] = [];
  const documents = withDocumentsMasked(input.bag, properties, evidence, (path) =>
    hiddenDocuments.push(path)
  );
  const definition = maskRenderedDefinition(documents, properties, evidence);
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
    ...hiddenDocuments,
    ...clearPlacesKept(given, input),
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
  const moved = movedTestOf(input, isSecretReference);
  const inLists = moved === undefined ? [] : listedSecretsIn(masked, moved);
  const remasked = maskAtCoordinates(masked, [
    ...kept.filter((coordinate) => shown(coordinate) && !holdsMaskAbove(coordinate)),
    ...inLists,
  ]);
  // A place recorded before may hold a secret that nothing else names any more.
  const publicTexts = moved?.publicTextsMaskedIn(remasked, [...hits, ...previous, ...kept]) ?? [];
  const isPublic = new Set(publicTexts.map(({ coordinate }) => JSON.stringify(coordinate)));
  const recorded = recordedInstead(remasked, input, moved);
  const isListed = (at: NoEchoCoordinate): boolean => at.some((own) => typeof own === 'number');
  const isRead = (at: NoEchoCoordinate): boolean => !recorded.has(String(at[0]));
  return {
    bag: withPropertiesReplaced(
      remasked,
      new Map([...withPublicTexts(remasked, publicTexts), ...recorded])
    ),
    leaves: canonicalCoordinates([
      // A list left as recorded has the order of the record.
      ...[...kept, ...hits, ...inLists].filter(
        (at) => (isRead(at) || !isListed(at)) && !isPublic.has(JSON.stringify(at))
      ),
      ...(observedMaskedLeavesOf({ observedMaskedLeaves: input.moved?.maskedLeaves }) ?? []).filter(
        (at) => !isRead(at) && isFromSnapshot(input, String(at[0]))
      ),
    ]),
    kept: [...recorded.keys()],
    filled: (moved?.filledKeys() ?? []).filter((key) => !recorded.has(key)),
    isDefinitionProven: definition.isProven,
    isDefinitionAsSent: definition.isAsSent,
  };
}

/** The properties of `bag` with the texts that `publicTextsMaskedIn` found there. */
function withPublicTexts(
  bag: Record<string, unknown>,
  texts: ReturnType<MovedSecretTest['publicTextsMaskedIn']>
): [string, unknown][] {
  const keys = new Set(texts.map(({ coordinate }) => String(coordinate[0])));
  const shown = replaceAtCoordinates(bag, texts);
  return [...keys].map((key) => [key, shown[key]]);
}

/** The declared properties: an old record can hold a `NoEcho` value there, and only name its place. */
export function withNoEchoMasked(
  record: Pick<OffTemplateEchoInput, 'properties' | 'noEchoLeaves'>
): Record<string, unknown> {
  return maskAtCoordinates(record.properties, noEchoLeavesOf(record) ?? []);
}

const placedKeysOf = (properties: Record<string, unknown>): ReadonlySet<string> =>
  new Set(isRenderedElsewhere(properties) ? RENDERED_DEFINITION_KEYS : []);

/** An earlier version can have saved a secret in clear, also at the place the template declares. */
export function withSnapshotMasked<R extends OffTemplateEchoRecord>(
  record: R,
  publicTokens: ReadonlySet<string> | undefined,
  isSecretReference: SecretReferenceTest
): R {
  const { observedProperties: snapshot, properties: own = {}, noEchoLeaves } = record;
  if (snapshot === undefined) return record;
  const properties = withNoEchoMasked({ properties: own, noEchoLeaves });
  const maskedLeaves = observedMaskedLeavesOf(record) ?? [];
  if (maskedLeaves.length === 0 && !mayShowASecret(properties)) return record;
  const found = clearSecretsIn(
    snapshot,
    { properties, publicTokens, placed: placedKeysOf(properties), maskedLeaves },
    isSecretReference
  );
  if (found.length === 0) return record;
  const listed = found.filter((at) => at.some((segment) => typeof segment === 'number'));
  const masked = { ...record, observedProperties: maskAtCoordinates(snapshot, found) };
  if (listed.length === 0) return masked;
  return { ...masked, observedMaskedLeaves: canonicalCoordinates([...maskedLeaves, ...listed]) };
}

/**
 * The record as drift compares it, and as it may show it. A text in a list that may be a secret is
 * compared, as a difference is one whatever the text is, but `isHidden` tells not to print it.
 */
export function snapshotForDrift<R extends OffTemplateEchoRecord>(
  record: R,
  publicTokens: ReadonlySet<string>
): { compared: R; shown: R; isHidden: (key: string, value: unknown) => boolean } {
  // Drift resolves a reference, so it knows the value from another text.
  const shown = withSnapshotMasked(record, publicTokens, () => false);
  const { observedProperties: snapshot } = record;
  if (shown === record || snapshot === undefined) {
    return { compared: record, shown, isHidden: () => false };
  }
  const hidden = maskedStringLeaves(shown.observedProperties, isMaskLeaf)
    .map((at) => ({ at, text: valueAtCoordinate(snapshot, at) }))
    .filter(({ text }) => !(typeof text === 'string' && isMaskLeaf(text)));
  const isListed = (at: NoEchoCoordinate): boolean => at.some((own) => typeof own === 'number');
  const listed = hidden.filter(({ at }) => isListed(at));
  const texts = new Set(listed.map(({ at, text }) => JSON.stringify([at[0], String(text)])));
  const outside = hidden.filter(({ at }) => !isListed(at)).map(({ at }) => at);
  return {
    compared: { ...record, observedProperties: maskAtCoordinates(snapshot, outside) },
    shown,
    isHidden: (key, value) => holdsText(value, (own) => texts.has(JSON.stringify([key, own]))),
  };
}

function holdsText(value: unknown, test: (text: string) => boolean): boolean {
  if (value === null || typeof value !== 'object') return test(String(value));
  return Object.values(value).some((child) => holdsText(child, test));
}

function withMovedSnapshotMasked(input: OffTemplateEchoInput): OffTemplateEchoInput {
  const { moved, properties, noEchoLeaves, publicTokens, provenPublic } = input;
  if (moved?.snapshot === undefined) return input;
  const record = {
    properties,
    noEchoLeaves,
    observedProperties: moved.snapshot,
    observedMaskedLeaves: moved.maskedLeaves,
  };
  const { observedProperties: snapshot, observedMaskedLeaves: maskedLeaves } = withSnapshotMasked(
    record,
    publicTokens,
    secretReferenceTest(provenPublic)
  );
  return { ...input, moved: { ...moved, snapshot, maskedLeaves } };
}

/** The secrets in clear that an accepted bag keeps from the snapshot. */
function clearPlacesKept(
  { bag, moved }: OffTemplateEchoInput,
  input: OffTemplateEchoInput
): NoEchoCoordinate[] {
  const snapshot = input.moved?.snapshot;
  if (moved?.isAccepted !== true || moved.snapshot === snapshot) return [];
  return maskedStringLeaves(snapshot, isMaskLeaf).filter((at) => {
    const own = valueAtCoordinate(moved.snapshot, at);
    return own !== valueAtCoordinate(snapshot, at) && own === valueAtCoordinate(bag, at);
  });
}

/** Finds what may be a secret that left its place, if a caller asks for it. */
function movedTestOf(
  input: OffTemplateEchoInput,
  isSecretReference: SecretReferenceTest
): MovedSecretTest | undefined {
  const { bag, readback = bag, moved, publicTokens } = input;
  if (moved === undefined) return undefined;
  const properties = withNoEchoMasked(input);
  return movedSecretTest(
    {
      baseline: moved.snapshot ?? properties,
      resolved: moved.resolved,
      properties,
      neverRead: moved.neverRead,
      publicTokens,
      placed: placedKeysOf(properties),
      isTemplate: moved.snapshot === undefined,
      maskedLeaves: observedMaskedLeavesOf({ observedMaskedLeaves: moved.maskedLeaves }),
    },
    readback,
    moved.provenPublic ? secretReferenceTest(moved.provenPublic) : isSecretReference
  );
}

/**
 * The properties of `bag` in which some text may be a secret that left its place, each with its
 * recorded value, and those where a guess would mask a public one. A mask there would hide every
 * later edit.
 */
function recordedInstead(
  bag: Record<string, unknown>,
  input: OffTemplateEchoInput,
  test: MovedSecretTest | undefined
): ReadonlyMap<string, unknown> {
  if (test === undefined || input.moved === undefined) return new Map();
  const { snapshot, neverRead, isAccepted } = input.moved;
  const guessed = isAccepted === true ? [] : test.unsureKeys();
  return new Map(
    [...new Set([...propertiesWithMovedSecrets(bag, test), ...guessed])].map((key) => [
      key,
      isFromSnapshot(input, key)
        ? snapshot![key]
        : recordedProperty(key, { baseline: withNoEchoMasked(input), neverRead }),
    ])
  );
}

/** An import may have another template than the snapshot, which can hold a new secret in clear. */
const isFromSnapshot = ({ moved, unsent, properties }: OffTemplateEchoInput, key: string) =>
  moved?.snapshot !== undefined && !(unsent && Object.hasOwn(properties, key));

/** `bag` with other values for some of its properties, `undefined` for none. */
export function withPropertiesReplaced(
  bag: Record<string, unknown>,
  values: ReadonlyMap<string, unknown>
): Record<string, unknown> {
  if (values.size === 0) return bag;
  return Object.fromEntries(
    Object.entries({ ...bag, ...Object.fromEntries(values) }).filter(
      ([key, value]) => value !== undefined || !values.has(key)
    )
  );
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

/** Whether a snapshot of an earlier version may show a secret of `properties`. */
function mayShowASecret(properties: Record<string, unknown>): boolean {
  return (
    isRenderedElsewhere(properties) ||
    maskedStringLeaves(properties, isMaskLeaf).length > 0 ||
    secretReferenceLeaves(properties, secretReferenceTest()).length > 0
  );
}

/** For a save that writes records back as read: none keeps a definition an older version saved. */
export function withDefinitionsMasked<R extends OffTemplateEchoRecord>(
  resources: Record<string, R>
): Record<string, R> {
  return Object.fromEntries(
    Object.entries(resources).map(([id, record]) => [
      id,
      record.observedProperties !== undefined && mayShowASecret(record.properties ?? {})
        ? withOffTemplateEchoesMasked(record, {})
        : record,
    ])
  );
}

/** The definition the snapshot of `record` holds, where that is known to hold no secret. */
export function provenDefinitionOf(record: OffTemplateEchoRecord): [string, unknown][] {
  const { observedProperties, provenDefinitionHash: proof } = record;
  if (observedProperties === undefined || proof === undefined) return [];
  const isProven = [false, true].some(
    (isAsSent) => proof === provenDefinitionHashOf(observedProperties, isAsSent, record.properties)
  );
  return isProven ? Object.entries(observedProperties).filter(([key]) => isRenderedKey([key])) : [];
}

export function withOffTemplateEchoesMasked<R extends OffTemplateEchoRecord>(
  record: R,
  raw: {
    readonly properties?: Record<string, unknown>;
    readonly readback?: Record<string, unknown>;
    readonly source?: Record<string, unknown> | undefined;
    readonly secretTexts?: readonly string[] | undefined;
    readonly isEditable?: boolean;
    readonly moved?: OffTemplateEchoInput['moved'];
    /** Told the properties left as recorded, and those with a text masked in a list. */
    readonly onKept?: (keys: readonly string[], filled: readonly string[]) => void;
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
  const { bag, leaves, kept, filled, isDefinitionProven, isDefinitionAsSent } =
    maskOffTemplateEchoes({
      bag: observed,
      ...(raw.readback !== undefined && { readback: raw.readback }),
      properties: record.properties ?? {},
      ...(raw.properties !== undefined && { resolvedProperties: raw.properties }),
      noEchoLeaves: record.noEchoLeaves,
      sourceProperties: raw.source,
      secretTexts: raw.secretTexts,
      isEditable: raw.isEditable ?? unsent,
      ...(raw.moved && { moved: raw.moved }),
      provenDefinitionHash: record.provenDefinitionHash,
      physicalId: record.physicalId,
      previous: record.observedMaskedLeaves,
      publicTokens,
      prior,
      unsent,
    });
  raw.onKept?.(kept, filled);
  const previous = JSON.stringify(observedMaskedLeavesOf(record) ?? []);
  // This pass hid each document it could not vouch for.
  const proof = isDefinitionProven
    ? provenDefinitionHashOf(bag, isDefinitionAsSent, record.properties)
    : documentProofOf(record.properties ?? {}, bag);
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
