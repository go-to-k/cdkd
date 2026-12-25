import { parse as parseYaml } from 'yaml';
import { isScalar, spellsScalar } from './scalar-text.js';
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
  type Span,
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
    const yaml = parseYaml(text, { logLevel: 'error' }) as unknown;
    // Refuses an alias that stands inside its own anchor.
    JSON.stringify(yaml);
    return yaml;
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
  return spans.length === 0 ? undefined : markedAt(declared, spans, isSecretReference);
}

function markedAt(
  declared: string,
  spans: readonly Span[],
  isSecretReference: SecretTest
): MarkedDefinition {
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

/** Whether no secret stands in a comment, or in a member another one replaces. */
function holdsEveryMark({ parsed, secrets }: MarkedDefinition): boolean {
  const text = JSON.stringify(parsed) ?? '';
  return secrets.every((_, i) => text.includes(`${MARK}${i}${MARK}`));
}

function holdsMarkedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsMarkedKey);
  return (
    isTree(value) &&
    Object.entries(value).some(([key, child]) => key.includes(MARK) || holdsMarkedKey(child))
  );
}

/** Whether `sent`, a document whose secrets stand at `spans`, has none outside its values. */
export function holdsSecretsInValuesOnly(sent: string, spans: readonly Span[]): boolean {
  const marked = markedAt(sent, spans, () => false);
  return (
    isTree(marked.parsed) &&
    !holdsMarkedKey(marked.parsed) &&
    hasSameShape(marked.parsed, parsedDocument(sent))
  );
}

/** The document `declared` spells with its references; undefined unless each stands in a value. */
export function declaredTreeOf(
  declared: string,
  isSecretReference: SecretTest
): object | undefined {
  const spans = spansOfRecorded(declared, isSecretReference);
  if (spans.length === 0 || !holdsSecretsInValuesOnly(declared, spans)) return undefined;
  const parsed = parsedDocument(declared);
  return isTree(parsed) ? parsed : undefined;
}

/** Whether `declared` is a document with a secret the parsed form does not show. */
export function losesASecret(declared: string, isSecretReference: SecretTest): boolean {
  const marked = markedDocumentOf(declared, isSecretReference);
  return marked !== undefined && isTree(marked.parsed) && !holdsEveryMark(marked);
}

export const isDocumentText = (text: string): boolean => isTree(parsedDocument(text));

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
  /** Whether the save that wrote `held` saw where each secret of it stood. */
  readonly isProven?: boolean | undefined;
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
  { isSecretReference, sent, secretTexts, isEditable, isProven }: DocumentEvidence
): unknown {
  if (held === undefined || held === null || isMaskLeaf(held)) return held;
  const marked = markedDocumentOf(declared, isSecretReference);
  if (marked === undefined) return held;
  if (!isTree(held)) {
    if (typeof held !== 'string') {
      // A text that is no document may come back as the number or boolean it spells.
      const isItself = sent === undefined || spellsScalar(sent, held);
      return isScalar(held) && !isTree(marked.parsed) && isItself ? declared : SECRET_MASK;
    }
    if (!isTree(marked.parsed)) return held;
    return spellsEach(tokensOf(declared, isSecretReference), held) ? held : SECRET_MASK;
  }
  if (marked.parsed === undefined) return SECRET_MASK;
  // No document to place: the baseline walk masks each leaf at an unsent reference.
  if (sent === undefined && !isTree(marked.parsed)) return held;
  if (!holdsEveryMark(marked)) {
    // No reader returns a YAML comment. A JSON one may keep the member that was replaced.
    const isComment =
      parsedJson(marked.text) === undefined &&
      (isProven || (sent !== undefined && hasSameShape(marked.parsed, parsedDocument(sent))));
    if (!isComment) return SECRET_MASK;
  }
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
