import { parse as parseYaml } from 'yaml';
import { SECRET_MASK } from './pairs.js';
import { dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import { isMaskLeaf } from './recorded-secrecy.js';
import {
  MARK,
  hasSameShape,
  parsedJson,
  render,
  spansOfRecorded,
  type MarkedDefinition,
} from './rendered-definition/marked-text.js';
import {
  hasOnlyPlacesOf,
  placed,
  placesOfMarked,
  strayTextTest,
  valueAt,
  type Placing,
} from './rendered-definition/places.js';

/**
 * A service that takes a document as text may read it back parsed or spelled anew, so the
 * declared text is no pair of what it holds.
 */

type SecretTest = (token: string) => boolean;

function parsedDocument(text: string): unknown {
  const json = parsedJson(text);
  if (json !== undefined) return json;
  try {
    return parseYaml(text, { logLevel: 'error' }) as unknown;
  } catch {
    return undefined;
  }
}

/** `declared` parsed, with a mark for each secret; undefined when it holds none. */
export function markedDocumentOf(
  declared: string,
  isSecretReference: SecretTest
): MarkedDefinition | undefined {
  const spans = spansOfRecorded(declared, isSecretReference);
  if (spans.length === 0) return undefined;
  if (declared.includes(MARK)) return { text: declared, parsed: undefined, secrets: [] };
  const json = render(declared, spans, undefined, isSecretReference, () => false);
  if (json.parsed !== undefined) return json;
  // YAML needs no quotes around a text, and would keep them inside one.
  let text = '';
  let at = 0;
  for (const [i, span] of spans.entries()) {
    text += `${declared.slice(at, span.start)}${MARK}${i}${MARK}`;
    at = span.end;
  }
  text += declared.slice(at);
  const secrets = spans.map((span) => ({
    text: span.text,
    placeholder: undefined,
    inString: true,
  }));
  return { text, parsed: parsedDocument(text), secrets };
}

const isTree = (value: unknown): value is object => typeof value === 'object' && value !== null;

export function isMarkedTree(marked: MarkedDefinition | undefined): boolean {
  return marked !== undefined && isTree(marked.parsed);
}

export interface DocumentEvidence {
  readonly isSecretReference: SecretTest;
  /** The text as sent, where that holds the secrets themselves. */
  readonly sent?: string | undefined;
  readonly secretTexts?: readonly string[] | undefined;
  /** Whether no write put `held` there, so a key of it may be a secret that moved. */
  readonly isEditable?: boolean | undefined;
}

function hasOtherKeys(marked: unknown, held: unknown): boolean {
  if (Array.isArray(held)) {
    return held.some((item, i) => hasOtherKeys(valueAt(marked, [i]), item));
  }
  return (
    isTree(held) &&
    Object.entries(held).some(([key, child]) => {
      const own = valueAt(marked, [key]);
      return own === undefined || hasOtherKeys(own, child);
    })
  );
}

/** What the record may keep of `held`, the readback of the text `declared`. */
export function placedDocument(
  declared: string,
  held: unknown,
  { isSecretReference, sent, secretTexts, isEditable }: DocumentEvidence
): unknown {
  if (held === undefined || held === null || isMaskLeaf(held)) return held;
  const marked = markedDocumentOf(declared, isSecretReference);
  if (marked === undefined) return held;
  if (!isTree(held)) {
    if (typeof held !== 'string') return SECRET_MASK;
    return !isTree(marked.parsed) || spellsEach(tokensOf(declared, isSecretReference), held)
      ? held
      : SECRET_MASK;
  }
  if (marked.parsed === undefined) return SECRET_MASK;
  // No document to place: the baseline walk masks each leaf at an unsent reference.
  if (sent === undefined && !isTree(marked.parsed)) return held;
  if (isEditable && hasOtherKeys(marked.parsed, held)) return SECRET_MASK;
  const { places, texts } = placesOfMarked(marked);
  const isClean = places.every(({ path, harmless = [] }) => {
    const leaf = valueAt(held, path);
    return isMaskLeaf(leaf) || (typeof leaf === 'string' && harmless.includes(leaf));
  });
  if (isClean) return held;
  const isWithin = sent !== undefined && hasSameShape(marked.parsed, parsedDocument(sent));
  if (sent !== undefined && !isWithin) return SECRET_MASK;
  const placing: Placing = {
    secrets: marked.secrets,
    secretTexts,
    isProven: isWithin,
    isMemberGone: false,
  };
  const next = placed(marked.parsed, held, placing).value;
  if (isMaskLeaf(next)) return next;
  if (placing.isMemberGone && !hasOnlyPlacesOf(marked.parsed, held)) return SECRET_MASK;
  if (isWithin) return next;
  const isStray = strayTextTest(places, (text) => texts.has(text), held);
  return isStray(marked.parsed, next) ? SECRET_MASK : next;
}

const tokensOf = (text: string, isSecretReference: SecretTest): string[] =>
  dynamicReferenceTokens(text).filter(isSecretReference);

/** Whether `held` spells each of `tokens` as often as the template does. */
export function spellsEach(tokens: readonly string[], held: string): boolean {
  return [...new Set(tokens)].every(
    (token) => held.split(token).length > tokens.filter((own) => own === token).length
  );
}
