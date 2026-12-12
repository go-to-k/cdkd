import {
  type Node as YamlNode,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parse as parseYaml,
  parseDocument,
} from 'yaml';
import type { JsonPatchOp } from './json-patch-generator.js';
import { isPlainObject, parsePointer, schemaPathOverlaps, toPointer } from './cc-patch-model.js';

/**
 * go-to-k/cdkd#8168 (the drift-side cousin is #7496): Cloud Control applies an
 * update patch on top of the model its read handler returns, and a read model
 * may RESPELL a string the template declares (YAML read back as JSON, a JSON
 * document reformatted). A patch that leaves the key alone then sends the
 * read-back spelling, and the service may refuse it. CloudFormation's handler
 * gets the template's model, so its request carries the declared spelling.
 *
 * - `AWS::Amplify::App`: `CustomHeaders` declared as the console's YAML
 *   (`customHeaders:\n  - pattern: '**'\n ...`) reads back as the inner JSON
 *   array (`[{"pattern":"**","headers":[...]}]`), and `UpdateApp` refuses it
 *   ("Invalid spec, yaml parsing error: Invalid spec, top level must be key
 *   value pairs"), so every update of such an app failed, a `Description`
 *   change included. The same patch plus a `replace` with the declared YAML
 *   succeeds, and CloudFormation's `UpdateApp` carries the declared YAML (both
 *   measured, us-east-1). `BuildSpec` (YAML too) reads back byte-identical.
 *
 * Two layers decide from PROVENANCE (the declared value is in the template,
 * so it is what to send), never from a list of bad spellings:
 *
 * 1. {@link CC_READ_BACK_RESPELLED_KEYS}: measured keys whose declared value is
 *    sent up front whenever the read-back spelling differs, or which are
 *    omitted (`remove`) while the template does not declare them, so such a
 *    type pays no refused update.
 * 2. {@link respelledDocumentReplaces}: the class net. On a content refusal
 *    of a deploy or rollback replay, the update is re-sent once with every
 *    declared top-level DOCUMENT string (one that parses as a YAML / JSON
 *    mapping or sequence) whose read-back spelling differs. Only after a
 *    refusal: re-sending a document the read model merely reformats changes
 *    what every other Cloud Control update sends (#8128 / #8145), and a
 *    declared SCALAR string the read model normalises (`EngineVersion: "5.0"`
 *    read back `"5.0.0"`) would reach the handler as a change CloudFormation
 *    never sends, so a scalar is never re-sent. Prose that happens to parse
 *    as YAML (`"Owner: team-a"`, `"- note"`, `"{{resolve:ssm:/a}}"`) counts as
 *    a document: such a string is re-sent as declared, once, and only after a
 *    content refusal, which is the value CloudFormation's request carries.
 */

/**
 * How a measured key's read model respells the declared document, which
 * `drift` needs to compare the two and `drift --revert` to send one back
 * (go-to-k/cdkd#8183). Required, so a row cannot exist without its revert
 * spelling.
 */
export interface RespelledKey {
  /**
   * The one top-level mapping key the read model strips: Amplify's declared
   * `customHeaders:\n  - pattern: ...` reads back as the list under
   * `customHeaders`. `drift --revert` sends a recorded read-back the template
   * does not spell as `{"<key>": <read-back>}` (JSON is YAML; `UpdateApp`
   * accepts `{"customHeaders":[...]}` and reads it back as the list,
   * measured us-east-1 2026-12-13).
   */
  readonly readBackUnwraps: string;
}

/**
 * Measured: top-level keys whose read-back respells the declared string (see
 * above). The read-back spelling is refused whether or not the template
 * declares the key: with `CustomHeaders` removed from the template (AWS keeps
 * the value, as under CloudFormation), every later update still re-sent the
 * read-back JSON and failed, so the app could not be updated until recreated.
 * The same update with `remove /CustomHeaders` succeeds and AWS keeps the
 * headers (measured); CloudFormation's request omits the undeclared key.
 */
export const CC_READ_BACK_RESPELLED_KEYS: Readonly<
  Record<string, Readonly<Record<string, RespelledKey>>>
> = {
  'AWS::Amplify::App': { CustomHeaders: { readBackUnwraps: 'customHeaders' } },
};

/**
 * Whether `text` is a document: a string that parses (YAML 1.2, which JSON is
 * a subset of) as a mapping or a sequence. Scalars, and text that does not
 * parse, are not.
 */
export function isDocumentString(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  try {
    const parsed: unknown = parseYaml(text, { logLevel: 'error' });
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

/** Whether an op of `patch` writes `key`, something below it, or the root. */
function touched(patch: readonly JsonPatchOp[], key: string): boolean {
  return patch.some((op) => {
    const tokens = parsePointer(op.path);
    return tokens === undefined || tokens.length === 0 || tokens[0] === key;
  });
}

/**
 * The `replace` for `key` when `desired` declares a string there, the read
 * model holds a DIFFERENT string, and no op of `patch` writes the key: the
 * declared spelling is what CloudFormation's request carries.
 */
function declaredSpelling(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown>,
  key: string
): JsonPatchOp | undefined {
  if (!Object.hasOwn(desired, key) || !Object.hasOwn(liveModel, key)) return undefined;
  const declared = desired[key];
  const live = liveModel[key];
  if (typeof declared !== 'string' || typeof live !== 'string' || declared === live)
    return undefined;
  if (touched(patch, key)) return undefined;
  return { op: 'replace', path: toPointer([key]), value: declared };
}

/**
 * Layer 1: `patch` plus, for each measured key of `resourceType`
 * ({@link CC_READ_BACK_RESPELLED_KEYS}) that no op writes, a `replace` with
 * the declared value where the read model respells a declared string, or a
 * `remove` where the template does not declare the key but the read model
 * holds a string (the request then omits it, as CloudFormation's does, and
 * AWS keeps the value). The caller passes only a template bag (a deploy, a
 * rollback replay); every other type, or nothing to change, returns the same
 * array.
 */
export function withMeasuredRespelledKeysDeclared(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined
): readonly JsonPatchOp[] {
  const keys = Object.hasOwn(CC_READ_BACK_RESPELLED_KEYS, resourceType)
    ? Object.keys(CC_READ_BACK_RESPELLED_KEYS[resourceType]!)
    : [];
  if (keys.length === 0 || liveModel === undefined) return patch;
  const extra = keys.flatMap((key): JsonPatchOp[] => {
    if (Object.hasOwn(desired, key))
      return [declaredSpelling(patch, desired, liveModel, key) ?? []].flat();
    return typeof liveModel[key] === 'string' && !touched(patch, key)
      ? [{ op: 'remove', path: toPointer([key]) }]
      : [];
  });
  return extra.length === 0 ? patch : [...patch, ...extra];
}

/** Whether the type's schema lets a top-level key be re-sent with its declared value. */
export type ReplaceableKey = (key: string) => boolean;

/**
 * {@link ReplaceableKey} over a registry schema: a top-level key the schema
 * names under `properties` that is not at or above a `createOnlyProperties`,
 * `readOnlyProperties` or `writeOnlyProperties` pointer, nor one of `immutable`
 * (the paths cdkd knows AWS fixes at creation beyond the schema).
 */
export function replaceableKeysOf(
  schema: unknown,
  immutable: ReadonlyArray<readonly string[]> = []
): ReplaceableKey {
  const root = isPlainObject(schema) ? schema : {};
  const properties = isPlainObject(root['properties']) ? root['properties'] : {};
  const guarded = ['createOnlyProperties', 'readOnlyProperties', 'writeOnlyProperties']
    .flatMap((name) => (Array.isArray(root[name]) ? (root[name] as unknown[]) : []))
    .filter((p): p is string => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => parsePointer(p.slice('/properties'.length))!)
    .concat(immutable.map((p) => [...p]));
  return (key) =>
    Object.hasOwn(properties, key) && !guarded.some((p) => schemaPathOverlaps(p, [key]));
}

/**
 * Layer 2, the class net: a `replace` with the declared value for every
 * top-level key where `desired` (a TEMPLATE bag) declares a document string
 * ({@link isDocumentString}), the read model holds a different string, no op
 * of `patch` writes the key, and `replaceable` allows it. Empty when none.
 * Not covered: a document string nested in an object or array (re-sending
 * the whole top-level value would drop siblings AWS filled in), a string the
 * read model returns as an object, and multi-document YAML (it does not parse
 * as one document).
 */
export function respelledDocumentReplaces(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown>,
  replaceable: ReplaceableKey
): JsonPatchOp[] {
  return Object.keys(desired).flatMap((key) => {
    if (!isDocumentString(desired[key]) || !replaceable(key)) return [];
    return declaredSpelling(patch, desired, liveModel, key) ?? [];
  });
}

/** The measured row for `key` of `resourceType`, or `undefined`. */
function respelledRow(resourceType: string, key: string): RespelledKey | undefined {
  if (!Object.hasOwn(CC_READ_BACK_RESPELLED_KEYS, resourceType)) return undefined;
  const row = CC_READ_BACK_RESPELLED_KEYS[resourceType]!;
  return Object.hasOwn(row, key) ? row[key] : undefined;
}

/**
 * The measured respelled top-level keys of `resourceType` (go-to-k/cdkd#8183),
 * empty for every other type.
 */
export function respelledKeysOf(resourceType: string): readonly string[] {
  return Object.hasOwn(CC_READ_BACK_RESPELLED_KEYS, resourceType)
    ? Object.keys(CC_READ_BACK_RESPELLED_KEYS[resourceType]!)
    : [];
}

/**
 * A non-string scalar of a parsed document, kept as its SOURCE spelling: YAML
 * 1.2 reads `0x1F` and `31`, `1.50` and `1.5`, `1e2` and `100.0` as equal
 * numbers, and a long number rounds to the nearest double, so two different
 * values could compare equal. Neither respelling is measured for a read
 * model, and a false "no drift" is worse than a reported one, so such
 * scalars compare by spelling (`true` / `null` / `31` read back as JSON spell
 * the same). Strings compare by value, quoted or plain.
 */
class ScalarSource {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}

/** `node` as plain data, scalars as {@link ScalarSource}; `undefined` for an alias or an unknown node. */
function nodeValue(node: YamlNode | null): unknown {
  if (node === null) return new ScalarSource('');
  if (isScalar(node)) {
    return typeof node.value === 'string'
      ? node.value
      : new ScalarSource(node.source ?? String(node.value));
  }
  if (isSeq(node)) {
    const items = node.items.map((item) => nodeValue(item as YamlNode | null));
    return items.includes(undefined) ? undefined : items;
  }
  if (isMap(node)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const pair of node.items) {
      const key = isScalar(pair.key) ? pair.key.value : undefined;
      if (typeof key !== 'string') return undefined;
      const value = nodeValue(pair.value as YamlNode | null);
      if (value === undefined) return undefined;
      out[key] = value;
    }
    return out;
  }
  if (isAlias(node)) return undefined;
  return undefined;
}

/**
 * The parsed value of a document string under `row`, with the read model's
 * wrapper key stripped, or `undefined` when `text` is not a mapping or
 * sequence document (or holds an alias, a non-string key, or a parse error).
 */
function documentValue(row: RespelledKey, text: unknown): { value: unknown } | undefined {
  if (typeof text !== 'string') return undefined;
  let parsed: unknown;
  try {
    const doc = parseDocument(text, { logLevel: 'error' });
    if (doc.errors.length > 0) return undefined;
    parsed = nodeValue(doc.contents as YamlNode | null);
  } catch {
    return undefined;
  }
  if (parsed === undefined || parsed instanceof ScalarSource || typeof parsed !== 'object')
    return undefined;
  if (
    isPlainObject(parsed) &&
    Object.keys(parsed).length === 1 &&
    Object.hasOwn(parsed, row.readBackUnwraps)
  ) {
    return { value: parsed[row.readBackUnwraps] };
  }
  return { value: parsed };
}

/** Structural equality: key order ignored, list order kept. */
function sameDocument(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof ScalarSource || b instanceof ScalarSource) {
    return a instanceof ScalarSource && b instanceof ScalarSource && a.source === b.source;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => sameDocument(v, b[i]))
    );
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameDocument(a[k], b[k]))
  );
}

/**
 * go-to-k/cdkd#8183: whether two strings at a measured respelled `key` of
 * `resourceType` are the same document: both parse (YAML 1.2, JSON
 * included) to the same value once the read model's wrapper key is stripped.
 * The declared YAML and its read-back JSON are equal; an edited header is
 * not. `false` for every key outside {@link CC_READ_BACK_RESPELLED_KEYS}.
 */
export function respelledDocumentsEqual(
  resourceType: string,
  key: string,
  a: unknown,
  b: unknown
): boolean {
  const row = respelledRow(resourceType, key);
  if (row === undefined) return false;
  const aDoc = documentValue(row, a);
  const bDoc = aDoc === undefined ? undefined : documentValue(row, b);
  return aDoc !== undefined && bDoc !== undefined && sameDocument(aDoc.value, bDoc.value);
}

/**
 * go-to-k/cdkd#8183: the string `drift --revert` sends for a measured
 * respelled `key` whose recorded baseline is `baseline`, or `undefined` to
 * send the baseline as it is:
 *
 * - the template's `declared` string when it is the same document
 *   ({@link respelledDocumentsEqual}): the spelling CloudFormation's request
 *   carries;
 * - otherwise (an `--accept`ed value, or a key the template no longer
 *   declares) a JSON read-back wrapped in the row's key, byte for byte:
 *   `{"customHeaders":<baseline>}`, which the service accepts where it
 *   refuses the bare read-back.
 *
 * A baseline already wrapped, or that is not JSON, is sent as it is.
 */
export function respelledRevertSpelling(
  resourceType: string,
  key: string,
  declared: unknown,
  baseline: unknown
): string | undefined {
  const row = respelledRow(resourceType, key);
  if (row === undefined || typeof baseline !== 'string') return undefined;
  if (
    typeof declared === 'string' &&
    respelledDocumentsEqual(resourceType, key, declared, baseline)
  )
    return declared;
  let parsed: unknown;
  try {
    parsed = JSON.parse(baseline);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') return undefined;
  if (
    isPlainObject(parsed) &&
    Object.keys(parsed).length === 1 &&
    Object.hasOwn(parsed, row.readBackUnwraps)
  )
    return undefined;
  return `{${JSON.stringify(row.readBackUnwraps)}:${baseline}}`;
}
