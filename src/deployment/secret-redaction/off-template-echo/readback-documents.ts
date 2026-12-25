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
  type DefinitionEvidence,
} from '../rendered-definition.js';
import {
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

/** Returns its first argument, with a mask or a recorded reference where a document holds a secret. */
export function withDocumentsMasked(
  bag: Record<string, unknown>,
  properties: Record<string, unknown>,
  evidence: DefinitionEvidence,
  onHidden: (path: readonly (string | number)[]) => void = () => undefined
): Record<string, unknown> {
  const { isSecretReference, sent, secretTexts, isEditable } = evidence;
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
    const above = isDefinitionKey(coordinate) ? undefined : textAbove(coordinate);
    if (above !== undefined) put(above, SECRET_MASK);
  }
  return out;
}
