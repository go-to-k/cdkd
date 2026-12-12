import { parse as parseYaml } from 'yaml';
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
 * Measured: top-level keys whose read-back respells the declared string (see
 * above). The read-back spelling is refused whether or not the template
 * declares the key: with `CustomHeaders` removed from the template (AWS keeps
 * the value, as under CloudFormation), every later update still re-sent the
 * read-back JSON and failed, so the app could not be updated until recreated.
 * The same update with `remove /CustomHeaders` succeeds and AWS keeps the
 * headers (measured); CloudFormation's request omits the undeclared key.
 */
export const CC_READ_BACK_RESPELLED_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Amplify::App': ['CustomHeaders'],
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
    ? CC_READ_BACK_RESPELLED_KEYS[resourceType]!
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
