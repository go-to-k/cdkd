import {
  replaceAtCoordinates,
  valueAtCoordinate,
  type NoEchoCoordinate,
} from '../noecho-leaves.js';
import { SECRET_MASK } from '../pairs.js';
import { isMaskLeaf } from '../recorded-secrecy.js';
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
  isMarkedTree,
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

/** Returns its first argument, with a mask or a recorded reference where a document holds a secret. */
export function withDocumentsMasked(
  bag: Record<string, unknown>,
  properties: Record<string, unknown>,
  evidence: DefinitionEvidence,
  onHidden: (path: readonly (string | number)[]) => void = () => undefined
): Record<string, unknown> {
  const { isSecretReference, sent, source, secretTexts, isEditable } = evidence;
  let out = bag;
  const put = (at: readonly (string | number)[], next: unknown): void => {
    const held = valueAtCoordinate(out, at);
    if (next === held) return;
    // Unsent, a mask below the property would read as drift, not as an incomplete snapshot.
    const isWhole = sent === undefined && isMaskLeaf(next);
    out = replaceAtCoordinates(out, [
      { coordinate: isWhole ? at.slice(0, 1) : [...at], value: next },
    ]);
    if (sent !== undefined) newlyMasked(held, next, at).forEach(onHidden);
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
    if (isDefinitionKey(coordinate)) continue;
    const above = textAbove(coordinate);
    if (above !== undefined) {
      put(above, SECRET_MASK);
      continue;
    }
    // No walk masks a key. Only a write tells whether the document has a secret in one.
    const raw = valueAtCoordinate(sent, coordinate);
    if (typeof raw !== 'string' || isMaskLeaf(raw)) continue;
    const at = readbackPathOf(out, properties, coordinate, isSecretReference);
    const places =
      at === undefined
        ? possiblePathsOf(out, properties, coordinate, isSecretReference, true)
        : [at];
    const trees = places.filter((place) => {
      const held = valueAtCoordinate(out, place);
      return held !== null && typeof held === 'object';
    });
    if (trees.length === 0) continue;
    // A short secret is in no list of texts, so every part the template fills counts as one.
    const spans = filledSpansOf(raw, valueAtCoordinate(source, coordinate));
    if (spans !== undefined && holdsSecretsInValuesOnly(raw, spans)) continue;
    for (const place of trees) put(place, SECRET_MASK);
  }
  return out;
}
