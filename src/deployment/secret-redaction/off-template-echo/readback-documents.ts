import { createHash } from 'node:crypto';
import {
  replaceAtCoordinates,
  valueAtCoordinate,
  type NoEchoCoordinate,
} from '../noecho-leaves.js';
import { SECRET_MASK } from '../pairs.js';
import { isMaskLeaf, mentionsMask } from '../recorded-secrecy.js';
import { isScalar } from '../scalar-text.js';
import { RENDERED_DEFINITION_KEYS } from '../redact-path/definition.js';
import { dynamicReferenceTokens } from '../redact-path/reference-tokens.js';
import { maskedStringLeaves } from '../removed-secret-keys.js';
import {
  newlyMasked,
  isRenderedElsewhere,
  filledSpansOf,
  type DefinitionEvidence,
} from '../rendered-definition.js';
import {
  declaredTreeOf,
  holdsSecretsInValuesOnly,
  isDocumentText,
  isMarkedTree,
  losesASecret,
  markedDocumentOf,
  placedDocument,
  spellsEach,
} from '../reshaped-document.js';
import {
  type SecretReferenceTest,
  secretReferenceLeaves,
  readbackPathOf,
  possiblePathsOf,
  secretReferenceTest,
} from './pairing.js';

export const isRenderedKey = ([key]: NoEchoCoordinate): boolean =>
  RENDERED_DEFINITION_KEYS.has(String(key));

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

/**
 * `properties` as a source for a snapshot that holds its documents parsed: each is then paired
 * member by member, where its text would leave no leaf certified.
 */
export function withDocumentsParsed(
  properties: Record<string, unknown>,
  bag: Record<string, unknown>,
  isIncluded: (key: string) => boolean
): Record<string, unknown> {
  const isSecretReference = secretReferenceTest();
  const parsed = secretReferenceLeaves(properties, isSecretReference).flatMap(
    ({ coordinate, text }) => {
      if (!isIncluded(String(coordinate[0])) || isRenderedKey(coordinate)) return [];
      const at = readbackPathOf(bag, properties, coordinate, isSecretReference);
      const held = at && valueAtCoordinate(bag, at);
      if (held === undefined || held === null || typeof held !== 'object') return [];
      const value = declaredTreeOf(text, isSecretReference);
      return value === undefined ? [] : [{ coordinate: [...coordinate], value }];
    }
  );
  return parsed.length === 0 ? properties : replaceAtCoordinates(properties, parsed);
}

/**
 * Stands for the parsed documents of `bag` whose secrets nothing can place again: the record holds
 * the text as the mask, or the parsed form lost one. Undefined when it has none.
 */
export function documentProofOf(
  properties: Record<string, unknown>,
  bag: Record<string, unknown>,
  isSecretReference: SecretReferenceTest = secretReferenceTest()
): string | undefined {
  const coordinates = [
    ...maskedStringLeaves(properties, isMaskLeaf),
    ...secretReferenceLeaves(properties, isSecretReference)
      .filter(({ text }) => losesASecret(text, isSecretReference))
      .map(({ coordinate }) => coordinate),
  ];
  const keys = new Set(
    coordinates
      .filter((coordinate) =>
        possiblePathsOf(bag, properties, coordinate, isSecretReference, true).some((path) => {
          const held = valueAtCoordinate(bag, path);
          return held !== null && typeof held === 'object';
        })
      )
      .map(([key]) => String(key))
  );
  if (keys.size === 0) return undefined;
  const held = [...keys].map((key) => [key, bag[key]]);
  return createHash('sha256')
    .update(JSON.stringify(['documents', ...held]))
    .digest('hex');
}

const hidesOrSpells = (held: string, tokens: readonly string[]): boolean =>
  mentionsMask(held) || spellsEach(tokens, held);

/** Whether AWS returned `sent` in another case or with other white space. */
function isRespelled(returned: unknown, sent: string): boolean {
  const plain = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
  return typeof returned === 'string' && plain(returned) === plain(sent);
}

/** Whether `held` has, in order, every text the template puts around `tokens`, and one at least. */
function fitsAround(text: string, tokens: readonly string[], held: string): boolean {
  let rest = text;
  const around = tokens.map((token) => {
    const at = rest.indexOf(token);
    const before = rest.slice(0, at);
    rest = rest.slice(at + token.length);
    return before;
  });
  if (rest === '' && around.every((part) => part === '')) return false;
  if (!held.startsWith(around[0]!) || !held.endsWith(rest)) return false;
  let from = 0;
  for (const part of around) {
    const at = held.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return from + rest.length <= held.length;
}

/** Returns its first argument, with a mask or a recorded reference where a document holds a secret. */
export function withDocumentsMasked(
  bag: Record<string, unknown>,
  properties: Record<string, unknown>,
  evidence: DefinitionEvidence,
  onHidden: (path: readonly (string | number)[]) => void = () => undefined
): Record<string, unknown> {
  const { isSecretReference, sent, source, secretTexts, isEditable, isStored, proof } = evidence;
  const readback = evidence.readback ?? bag;
  const isSaved = sent !== undefined || isStored === true;
  const isProven =
    proof !== undefined && proof === documentProofOf(properties, bag, isSecretReference);
  let out = bag;
  const put = (at: readonly (string | number)[], next: unknown): void => {
    const held = valueAtCoordinate(out, at);
    if (next === held) return;
    // Read by drift, a mask below the property would be an edit, not an incomplete snapshot. A save
    // lists its place, and a rollback restores from what stands beside it.
    const isWhole = !isSaved && isMaskLeaf(next);
    out = replaceAtCoordinates(out, [
      { coordinate: isWhole ? at.slice(0, 1) : [...at], value: next },
    ]);
    if (isSaved) newlyMasked(held, next, at).forEach(onHidden);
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
  /** Whether the template spells `held` in the property `key`, so that the text is public. */
  const isDeclared = (key: string | number, held: unknown): boolean =>
    maskedStringLeaves(properties[key], (text) => text === held).length > 0;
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
      isProven,
    };
    const isDocument = isMarkedTree(markedDocumentOf(text, isSecretReference));
    // Nothing names the item, so each one that may hold the document or value is taken for it.
    const places =
      at === undefined
        ? possiblePathsOf(out, properties, coordinate, isSecretReference, true)
        : [at];
    for (const place of places) {
      const held = valueAtCoordinate(out, place);
      if (at !== undefined) put(place, placedDocument(text, held, own));
      else if (typeof held === 'number' || typeof held === 'boolean') put(place, SECRET_MASK);
      else if (isDocument && held !== null && typeof held === 'object') {
        put(place, placedDocument(text, held, own));
      }
    }
    if (!coordinate.some((segment) => typeof segment === 'number')) continue;
    // The walks by value find no short text, and mask one they cannot place.
    if (own.sent !== undefined) {
      for (const place of places) {
        const returned = valueAtCoordinate(readback, place);
        if (returned === own.sent) put(place, text);
        // The reference would never compare equal to another spelling.
        else if (isRespelled(returned, own.sent)) {
          const current = valueAtCoordinate(out, place);
          if (isMaskLeaf(current)) onHidden(place);
          else if (current === returned) put(place, SECRET_MASK);
        }
      }
      continue;
    }
    // They leave a text of a list alone when this run did not resolve it.
    const tokens = dynamicReferenceTokens(text).filter(isSecretReference);
    const texts = places.flatMap((place) => {
      const held = valueAtCoordinate(out, place);
      return typeof held === 'string' ? [{ place, held }] : [];
    });
    if (texts.some(({ held }) => hidesOrSpells(held, tokens))) continue;
    for (const { place, held } of texts) {
      if (fitsAround(text, tokens, held) && !isDeclared(coordinate[0]!, held)) {
        put(place, SECRET_MASK);
      }
    }
  }
  for (const coordinate of maskedStringLeaves(properties, isMaskLeaf)) {
    if (isDefinitionKey(coordinate)) continue;
    const above = textAbove(coordinate);
    if (above !== undefined) {
      put(above, SECRET_MASK);
      continue;
    }
    const at = readbackPathOf(out, properties, coordinate, isSecretReference);
    const places =
      at === undefined
        ? possiblePathsOf(out, properties, coordinate, isSecretReference, true)
        : [at];
    const raw = valueAtCoordinate(sent, coordinate);
    const isUnresolved = isStored || isMaskLeaf(raw);
    const isSent = typeof raw === 'string' && !isUnresolved;
    for (const place of places) {
      const held = valueAtCoordinate(out, place);
      if (!isScalar(held)) continue;
      if (typeof held === 'string') {
        if (isSent || mentionsMask(held)) continue;
        if (at === undefined && isDeclared(coordinate[0]!, held)) continue;
        // The walks by value mask a text whose secret this run resolved.
        if (!isUnresolved && !isDocumentText(held)) continue;
      }
      out = replaceAtCoordinates(out, [{ coordinate: place, value: SECRET_MASK }]);
      if (isSaved) onHidden(place);
    }
    const trees = places.filter((place) => {
      const held = valueAtCoordinate(out, place);
      return held !== null && typeof held === 'object';
    });
    if (trees.length === 0 || isProven) continue;
    // No walk masks a key, and only a write tells whether the document has a secret in one.
    if (isSent) {
      // A short secret is in no list of texts, so every part the template fills counts as one.
      const spans = filledSpansOf(raw, valueAtCoordinate(source, coordinate));
      if (spans !== undefined && holdsSecretsInValuesOnly(raw, spans)) continue;
    }
    for (const place of trees) put(place, SECRET_MASK);
  }
  return out;
}
