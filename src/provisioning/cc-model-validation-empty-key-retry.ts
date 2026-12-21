import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';
import { displayIdent } from '../utils/display-safe.js';
import { describeTypeWithThrottleRetry, hasNoRegistrySchema } from './describe-type.js';
import { immutablePathsBeyondSchema } from './cc-update-immutable-paths.js';
import {
  appliedModel,
  isPlainObject,
  isPrefix,
  parsePointer,
  schemaMemberGuard,
  toPointer,
  valueAtIndexed,
  type Json,
} from './cc-patch-model.js';
import { carriedLivePaths } from './cc-nested-create-only-patch.js';
import { withoutParentEmptyingRemovals } from './cc-emptied-parent-removals.js';
import {
  withMeasuredFeatureKeysAsDeclared,
  withOffFeatureSettingsGuard,
} from './cc-read-model-omitted-enablers.js';
import { refusalText } from './cc-up-front-removal-fallback.js';
import { keptUndeclaredLog, unnamedRefusalFallbacks } from './cc-kept-undeclared-retry.js';
import {
  isContentRefusalCode,
  nameSpelledIn,
  namedMemberRetryPatch,
} from './cc-named-member-retry.js';
import {
  replaceableKeysOf,
  respelledDocumentReplaces,
  withMeasuredRespelledKeysDeclared,
  type ReplaceableKey,
} from './cc-read-back-respelled-strings.js';

/**
 * go-to-k/cdkd#7799, go-to-k/cdkd#8033: an update refused over a member the
 * Cloud Control read model spells as an empty value.
 *
 * Cloud Control applies an update patch on top of the model its read handler
 * returns. Where that model spells "not set" as `[]`, `""` or `{}`, a patch
 * that never mentions the member still sends the empty value, and either
 * check may refuse it:
 *
 * - Cloud Control's OWN model validation, synchronously, naming the member by
 *   JSON pointer at any depth (`Model validation failed (#/Tags: expected minimum
 *   item count: 1, found: 0)`, #7798; `#/Name: expected minLength`, #6676;
 *   `#/Description: ... [pattern]`, #7262).
 * - The SERVICE API the handler calls, at ANY depth, in the standard
 *   AWS/Smithy validation shape (`1 validation error detected: Value '[]' at
 *   'match.httpMatch.headerMatches' failed to satisfy constraint: Member must
 *   have length greater than or equal to 1`, #8033). This arrives as the
 *   update's asynchronous `FAILED` status message (or a synchronous
 *   `ValidationException`), its path in the API's camelCase member names.
 *
 * `withUndeclaredEmptyMembersRemoved` (below, go-to-k/cdkd#8078) avoids the refused round
 * trip for an undeclared empty list or string of ANY type, and `CC_READ_BACK_EMPTY_KEYS`
 * (`cc-read-back-empty-keys.ts`) for a measured empty map; this decides the same `remove`
 * per refusal for what those leave (a failed pre-send read, an empty map nobody measured).
 * It re-sends nothing declared (not go-to-k/cdkd#6684's general rule): the remove touches
 * only a member the request held empty and the desired bag does not set.
 */

/** The empty value a refusal names: an empty list / map / string, or a `null` member under an empty map. */
export type EmptyShape = 'list' | 'map' | 'string' | 'null';

/** Which empty-value constraint a Cloud Control model-validation refusal names. */
export type EmptyValueConstraint = 'minItems' | 'minLength' | 'minProperties' | 'pattern';

/** A Cloud Control model-validation refusal: one top-level key. */
export interface EmptyValueRefusal {
  /** The refused top-level key, from the message's JSON pointer (never a value). */
  readonly key: string;
  readonly constraint: EmptyValueConstraint;
}

/** One refused member, from either message shape. */
export interface EmptyMemberRefusal {
  /**
   * The member path as the message names it. A model-validation pointer
   * names the schema key exactly; a service message names API members in
   * camelCase, matched to the model's keys case-insensitively.
   */
  readonly path: readonly string[];
  readonly exact: boolean;
  readonly empty: EmptyShape;
}

// A pointer of identifier segments, `#/<Key>` or `#/<Key>/<Member>/...`.
// A numeric segment (an array index) or an RFC 6901 escape does not match:
// such a member is not mapped, so it is never retried.
const REFUSAL = /^Model validation failed \(#((?:\/[A-Za-z_][A-Za-z0-9_]*)+): (.+)\)$/;

// Every form says the value found was EMPTY (`found: 0` / `actual: 0`); the
// expected minimum does not matter, only that the live value is empty.
const CONSTRAINTS: ReadonlyArray<readonly [RegExp, EmptyValueConstraint]> = [
  [/^expected minimum item count: [1-9]\d*, found: 0$/, 'minItems'],
  [/^expected minLength: [1-9]\d*, actual: 0$/, 'minLength'],
  [/^expected minimum property count: [1-9]\d*, found: 0$/, 'minProperties'],
  // Says nothing about the value: decided only when the live value is `""`.
  [/^failed validation constraint for keyword \[pattern\]$/, 'pattern'],
];

const CONSTRAINT_SHAPE: Record<EmptyValueConstraint, EmptyShape> = {
  minItems: 'list',
  minLength: 'string',
  minProperties: 'map',
  pattern: 'string',
};

function matchModelValidation(
  error: unknown
): { path: string[]; constraint: EmptyValueConstraint } | undefined {
  const { name, message } = errorFields(error);
  if (name !== 'ValidationException' || message === undefined) return undefined;
  const match = REFUSAL.exec(message.trim());
  if (match === null) return undefined;
  const found = CONSTRAINTS.find(([form]) => form.test(match[2]!));
  return found === undefined
    ? undefined
    : { path: match[1]!.slice(1).split('/'), constraint: found[1] };
}

/**
 * The refused member when `error` is Cloud Control's synchronous
 * model-validation `ValidationException` over ONE member, at any depth, in one
 * of the empty-value forms; `undefined` for every other error (an indexed
 * pointer, a multi-violation message, another constraint, another error
 * class). Schema pointers name the model's keys exactly.
 */
export function parseModelValidationRefusal(error: unknown): EmptyMemberRefusal | undefined {
  const found = matchModelValidation(error);
  return found === undefined
    ? undefined
    : { path: found.path, exact: true, empty: CONSTRAINT_SHAPE[found.constraint] };
}

/** {@link parseModelValidationRefusal} for a top-level key, as the #7799 key-and-constraint record. */
export function parseEmptyValueRefusal(error: unknown): EmptyValueRefusal | undefined {
  const found = matchModelValidation(error);
  return found === undefined || found.path.length !== 1
    ? undefined
    : { key: found.path[0]!, constraint: found.constraint };
}

// `N validation error(s) detected: ` opens the service shape; it follows the
// start of the text, cdkd's `UPDATE failed for <id>: ` prefix, or a handler's
// `Resource handler returned message: "` quote (closed before the trailers).
const SERVICE_HEAD = /(?:^|: )("?)([1-9]\d*) validation errors? detected: /;
// One violation. The value token is only an EMPTY one: any other value is not
// this class, and an unrecognized entry refuses the whole message.
const SERVICE_ENTRY =
  /^Value (null|'\[\]'|'\{\}'|'') at '([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)' failed to satisfy constraint: (.+)$/s;
const LENGTH = /^Member must have length greater than or equal to [1-9]\d*$/;
const PATTERN = /^Member must satisfy regular expression pattern: .+$/s;
const NOT_NULL = /^Member must not be null$/;
// The SDK / handler trailers after the last entry: `(Service: X, Status Code:
// 400, Request ID: ...)`, `(SDK Attempt Count: 1)`, `(RequestToken: ...)`.
const TRAILER =
  /\s*\((?:Service|SDK Attempt Count|RequestToken|HandlerErrorCode|Request ID)\b[^()]*\)\s*$/;

const TOKEN_SHAPE: Record<string, EmptyShape> = {
  null: 'null',
  "'[]'": 'list',
  "'{}'": 'map',
  "''": 'string',
};

/**
 * The refused members when `error` is the service's validation refusal in the
 * AWS/Smithy shape, every listed violation an empty value; `undefined` when
 * any entry is something else (all or none), or for another error class. Read
 * from a synchronous `ValidationException` or an UPDATE's `FAILED` event.
 */
export function parseServiceEmptyValueRefusals(
  error: unknown
): readonly EmptyMemberRefusal[] | undefined {
  const { name, message, ccOperation } = errorFields(error);
  if (message === undefined) return undefined;
  const failedUpdate = name === 'CloudControlOperationFailedError' && ccOperation === 'UPDATE';
  if (name !== 'ValidationException' && !failedUpdate) return undefined;
  const head = SERVICE_HEAD.exec(message);
  if (head === null) return undefined;
  let body = message.slice(head.index + head[0].length).trim();
  while (TRAILER.test(body)) body = body.replace(TRAILER, '');
  if (head[1] === '"') {
    // The quoted message ends at its closing quote; the SDK's own trailers sit inside it.
    // Defensive: an unclosed quote also fails the entry parse once its last character is cut.
    if (!body.endsWith('"')) return undefined;
    body = body.slice(0, -1);
    while (TRAILER.test(body)) body = body.replace(TRAILER, '');
  }
  const entries = body.split(/; (?=Value )/);
  if (entries.length !== Number(head[2])) return undefined;
  const refusals: EmptyMemberRefusal[] = [];
  for (const entry of entries) {
    const match = SERVICE_ENTRY.exec(entry.trim());
    if (match === null) return undefined;
    const empty = TOKEN_SHAPE[match[1]!]!;
    const constraint = match[3]!.trim();
    const accepted =
      empty === 'null'
        ? NOT_NULL.test(constraint)
        : LENGTH.test(constraint) || (empty === 'string' && PATTERN.test(constraint));
    if (!accepted) return undefined;
    refusals.push({ path: match[2]!.split('.'), exact: false, empty });
  }
  return refusals;
}

/** Every refused member in `error`, from either shape; `undefined` for anything else. */
export function parseEmptyMemberRefusals(
  error: unknown
): readonly EmptyMemberRefusal[] | undefined {
  const model = parseModelValidationRefusal(error);
  if (model !== undefined) return [model];
  return parseServiceEmptyValueRefusals(error);
}

function errorFields(error: unknown): {
  name?: unknown;
  message?: string | undefined;
  ccOperation?: unknown;
} {
  if (error === null || typeof error !== 'object') return {};
  const { name, message, ccOperation } = error as Record<string, unknown>;
  return { name, ccOperation, message: typeof message === 'string' ? message : undefined };
}

function isEmptyAs(shape: Exclude<EmptyShape, 'null'>, value: unknown): boolean {
  switch (shape) {
    case 'list':
      return Array.isArray(value) && value.length === 0;
    case 'map':
      return isPlainObject(value) && Object.keys(value).length === 0;
    case 'string':
      return value === '';
  }
}

/**
 * Map `refusal` onto the request model's keys: the pointer to remove and the
 * empty value it holds, or `undefined` when the model does not hold an empty
 * value there. A case-insensitive segment that matches no key, or more than
 * one, or crosses an array, maps nowhere. A `null` member maps to the nearest
 * container when that container is an empty map (the service saw `{}` and
 * read the member as missing).
 */
function resolveRefusal(
  sent: Json,
  refusal: EmptyMemberRefusal
): { tokens: string[]; value: unknown } | undefined {
  const tokens: string[] = [];
  let node: unknown = sent;
  for (const segment of refusal.path) {
    if (!isPlainObject(node)) return undefined;
    const keys = refusal.exact
      ? Object.hasOwn(node, segment)
        ? [segment]
        : []
      : Object.keys(node).filter((k) => k.toLowerCase() === segment.toLowerCase());
    if (keys.length > 1) return undefined;
    if (keys.length === 0) {
      return refusal.empty === 'null' && tokens.length > 0 && isEmptyAs('map', node)
        ? { tokens, value: node }
        : undefined;
    }
    tokens.push(keys[0]!);
    node = node[keys[0]!];
  }
  if (refusal.empty === 'null' || !isEmptyAs(refusal.empty, node)) return undefined;
  return { tokens, value: node };
}

/** The value at `tokens` in `root` (object members only), or `undefined`; `null` when an ancestor is not an object. */
function valueAt(root: unknown, tokens: readonly string[]): unknown {
  let node = root;
  for (const token of tokens) {
    if (node === undefined) return undefined;
    if (!isPlainObject(node)) return null;
    node = Object.hasOwn(node, token) ? node[token] : undefined;
  }
  return node;
}

/**
 * The patch to re-send once for `refusals`, or `undefined` when the refusal
 * must propagate. Every refusal must map; each needs ALL of:
 *
 * - The request model (`patch` applied to `liveModel`, the Cloud Control read
 *   model) HOLDS the member with the empty value the refusal names.
 * - `desired` omits it or holds that same empty value (a `drift --revert` bag
 *   is the AWS read-back, which may carry it): the request then omits it, as
 *   a CloudFormation update does.
 * - At most one op of `patch` reaches it: none (the value came from the read
 *   model: `remove` it), an `add` / `replace` OF that empty value at it
 *   (becomes the `remove`; the read model must hold the member), or an
 *   `add` / `replace` of an ancestor (the member is deleted from that op's
 *   value). An op below it is not this request.
 */
export function emptyMemberRetryPatch(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  refusals: readonly EmptyMemberRefusal[]
): JsonPatchOp[] | undefined {
  const decision = decideEmptyMemberRetry(patch, desired, liveModel, refusals);
  return decision !== undefined && 'retry' in decision ? decision.retry : undefined;
}

/**
 * {@link emptyMemberRetryPatch}'s decision, naming the one decline that has a
 * cause to report: `declaredEmpty` is the member the desired bag declares
 * non-empty while the request model (the read model) holds it empty
 * (go-to-k/cdkd#8062). Every other decline is `undefined`.
 */
function decideEmptyMemberRetry(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  refusals: readonly EmptyMemberRefusal[]
): { retry: JsonPatchOp[] } | { declaredEmpty: readonly string[] } | undefined {
  if (liveModel === undefined || refusals.length === 0) return undefined;
  const sent = appliedModel(liveModel, patch);
  if (sent === undefined) return undefined;
  const targets: Array<{ tokens: string[]; value: unknown }> = [];
  for (const refusal of refusals) {
    const target = resolveRefusal(sent, refusal);
    if (target === undefined) return undefined;
    // Two refusals on one member, or one inside the other: not decided here.
    // Defensive: the second would also meet the first's op and be refused.
    if (
      targets.some((t) => isPrefix(t.tokens, target.tokens) || isPrefix(target.tokens, t.tokens))
    ) {
      return undefined;
    }
    const declared = valueAt(desired, target.tokens);
    if (declared !== undefined && !isDeepStrictEqual(declared, target.value)) {
      return { declaredEmpty: target.tokens };
    }
    targets.push(target);
  }
  let out: JsonPatchOp[] = [...patch];
  for (const { tokens, value } of targets) {
    const path = toPointer(tokens);
    const reaching = out
      .map((op, index) => ({ op, index, at: parsePointer(op.path)! }))
      .filter(({ at }) => isPrefix(at, tokens) || isPrefix(tokens, at));
    if (reaching.length === 0) {
      out.push({ op: 'remove', path });
      continue;
    }
    if (reaching.length > 1) return undefined;
    const { op, index, at } = reaching[0]!;
    // Defensive: an op below the member cannot leave it empty and pass
    // resolveRefusal (a `remove` is refused here by kind, an `add` / `replace`
    // makes it non-empty), but the patch is never rewritten under one.
    if (at.length > tokens.length || (op.op !== 'add' && op.op !== 'replace')) return undefined;
    if (at.length === tokens.length) {
      // A `remove` of a member the read model lacks fails the whole patch
      // (RFC 6902), and an absent member is not the refused value.
      if (!isDeepStrictEqual(op.value, value) || valueAt(liveModel, tokens) === undefined) {
        return undefined;
      }
      out = out.map((o, i) => (i === index ? { op: 'remove', path } : o));
      continue;
    }
    const pruned = structuredClone(op.value);
    const container = valueAt(pruned, tokens.slice(at.length, -1));
    const last = tokens[tokens.length - 1]!;
    // Defensive: `sent` was built from this op's value, so it holds `value` here.
    if (!isPlainObject(container) || !isDeepStrictEqual(container[last], value)) return undefined;
    delete container[last];
    out = out.map((o, i) => (i === index ? { ...o, value: pruned } : o));
  }
  return { retry: out };
}

/**
 * {@link emptyMemberRetryPatch} for one Cloud Control model-validation
 * refusal (a top-level key).
 */
export function emptyKeyRetryPatch(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  refusal: EmptyValueRefusal
): JsonPatchOp[] | undefined {
  return emptyMemberRetryPatch(patch, desired, liveModel, [
    { path: [refusal.key], exact: true, empty: CONSTRAINT_SHAPE[refusal.constraint] },
  ]);
}

/** `Tags`, `Match.HttpMatch.HeaderMatches`: a refusal's path for a log line (names only, never values). */
export function describeRefusals(refusals: readonly EmptyMemberRefusal[]): string {
  return refusals.map((r) => `${r.path.join('.')} (${r.empty})`).join(', ');
}

/**
 * go-to-k/cdkd#8062: the cause appended to a refusal the declared gate
 * declined. `tokens` is the member's path; each segment is a schema key or a
 * map key, shown through `displayIdent`. The declared VALUE is never shown: it
 * may be secret-derived.
 */
export function declaredEmptyReadBackCause(tokens: readonly string[]): string {
  const path = tokens.map((t) => displayIdent(t)).join('.');
  return (
    `\ncdkd: the template declares ${path}, but Cloud Control's read model holds it empty: ` +
    `AWS did not keep the declared value, or it was emptied outside cdkd. Cloud Control ` +
    `applies the update on top of that read model, so it is refused (for a value AWS drops, ` +
    `every update is); CloudFormation compares against the previous template instead. ` +
    `Unless it was emptied outside cdkd, please report the resource type at ` +
    `https://github.com/go-to-k/cdkd/issues (go-to-k/cdkd#8062 lists this class; ` +
    `AWS::SSM::Document is deployed through an SDK provider for this reason).`
  );
}

/**
 * {@link sendWithEmptyKeyRetry}'s retry callbacks, each writing one line: to
 * `log` (debug), except the named-member retry, which removes NON-empty values
 * and so goes to `warn` when given (go-to-k/cdkd#8165 review).
 */
export function retryDebugLogs(
  logicalId: string,
  log: (line: string) => void,
  warn: (line: string) => void = log
): {
  onRetry: (refusals: readonly EmptyMemberRefusal[]) => void;
  onRemovalRefused: (paths: readonly string[]) => void;
  onNamedMemberRetry: (paths: readonly string[]) => void;
  onDeclaredSpellingRetry: (paths: readonly string[]) => void;
  onDeclaredSpellingSent: (paths: readonly string[]) => void;
  onFeatureKeysSent: (ops: readonly JsonPatchOp[]) => void;
  onUpFrontRemovalsDropped: (paths: readonly string[]) => void;
  onKeptUndeclaredRemoved: (paths: readonly string[]) => void;
} {
  return {
    ...keptUndeclaredLog(logicalId, warn),
    onRetry: (refusals) =>
      log(
        `${logicalId}: the update was refused over read-back empty ${describeRefusals(refusals)}; re-sending it with those members removed (go-to-k/cdkd#7799, #8033)`
      ),
    // go-to-k/cdkd#8145: a refusal named an up-front removal.
    onRemovalRefused: (paths) =>
      log(
        `${logicalId}: the update was refused over the removal of undeclared read-back empty ${paths.map((p) => displayIdent(p)).join(', ')}; re-sending it with those members kept (go-to-k/cdkd#8145)`
      ),
    onUpFrontRemovalsDropped: (paths) =>
      log(
        `${logicalId}: the update was refused without naming a member; re-sending it once keeping the read-back empty ${paths.map((p) => displayIdent(p)).join(', ')} (go-to-k/cdkd#8708)`
      ),
    // go-to-k/cdkd#8165: the refusal named members AWS filled in.
    onNamedMemberRetry: (paths) =>
      warn(
        `${logicalId}: the update was refused naming ${paths.map((p) => displayIdent(p)).join(', ')} or a member under them, which the template does not declare (AWS filled them in, or they were set outside cdkd); re-sending it once with those members removed, as CloudFormation's template-only request omits them (go-to-k/cdkd#8165)`
      ),
    // go-to-k/cdkd#8168: a measured respelled key goes out as declared.
    onDeclaredSpellingSent: (paths) =>
      log(
        `${logicalId}: ${paths.map((p) => displayIdent(p)).join(', ')} goes out as the template has it (its value, or omitted where undeclared), not as Cloud Control's read model spells it (go-to-k/cdkd#8168)`
      ),
    onFeatureKeysSent: (ops) =>
      log(
        `${logicalId}: ${ops.map((op) => `${op.op} ${displayIdent(op.path)}`).join(', ')} goes out as the template has it: Cloud Control's read model omits a declared enabler while its feature is off, or keeps an undeclared setting after it (go-to-k/cdkd#8579, #8800)`
      ),
    // go-to-k/cdkd#8168: the read model respells declared documents.
    onDeclaredSpellingRetry: (paths) =>
      warn(
        `${logicalId}: the update was refused, and Cloud Control's read model spells ${paths.map((p) => displayIdent(p)).join(', ')} differently from the template; re-sending it once with the template's values, as CloudFormation's request carries them (go-to-k/cdkd#8168)`
      ),
  };
}

/** An empty list or string: what a read model spells for "not set". */
function isUndeclarableEmpty(value: unknown): boolean {
  return value === '' || (Array.isArray(value) && value.length === 0);
}

/** Whether the type's schema lets {@link withUndeclaredEmptyMembersRemoved} remove the member at a path. */
export type RemovableMember = (tokens: readonly string[]) => boolean;

/**
 * go-to-k/cdkd#8078: {@link RemovableMember} over a registry schema. A member
 * is removable only when the schema NAMES it as an optional list or string:
 *
 * - every step resolves through `properties` (and `$ref` / `items`): a member
 *   of a MAP (`patternProperties` / `additionalProperties`) is a user's entry,
 *   never "not set" (`DefaultArguments: { "--flag": "" }`), and a path the
 *   schema does not spell (a combinator, an unknown key) is left alone;
 * - its parent does not list it as `required` (a tag's `Value: ""`);
 * - its schema type is `array` or `string`;
 * - it is not at, above or below a `createOnlyProperties` /
 *   `readOnlyProperties` pointer (`*` for any index): Cloud Control refuses a
 *   patch removing one ("createOnlyProperties
 *   [/properties/ClusteringKeyColumns] cannot be updated", a Keyspaces
 *   table's read-back `[]`, measured);
 * - it is not at, above or below one of `immutable`, the paths cdkd knows AWS
 *   fixes at creation although the schema leaves them mutable
 *   (`immutablePathsBeyondSchema`, go-to-k/cdkd#8145: a user pool's read-back
 *   `AliasAttributes: []` removed is "Updates are not allowed for property -
 *   AliasAttributes", measured).
 */
export function removableMembersOf(
  schema: unknown,
  immutable: ReadonlyArray<readonly string[]> = []
): RemovableMember {
  return schemaMemberGuard(schema, immutable, ['array', 'string']);
}

interface SchemaGuards {
  /** {@link removableMembersOf}: optional list / string members. */
  readonly empty: RemovableMember;
  /** Any optional member (go-to-k/cdkd#8165's named-member retry). */
  readonly named: RemovableMember;
  /** A top-level key that may be re-sent as declared (go-to-k/cdkd#8168). */
  readonly replaceable: ReplaceableKey;
}

const removableCache = new Map<string, Promise<SchemaGuards | undefined>>();

/** Test-only: forget the cached schemas. */
export function clearRemovableMembersCache(): void {
  removableCache.clear();
}

function schemaGuards(resourceType: string): Promise<SchemaGuards | undefined> {
  if (hasNoRegistrySchema(resourceType)) return Promise.resolve(undefined);
  const cached = removableCache.get(resourceType);
  if (cached !== undefined) return cached;
  const lookup = Promise.resolve()
    .then(() => describeTypeWithThrottleRetry(resourceType))
    .then((response): SchemaGuards | undefined => {
      const schema: unknown = response?.Schema;
      if (typeof schema !== 'string') return undefined;
      const parsed = JSON.parse(schema) as unknown;
      const immutable = immutablePathsBeyondSchema(resourceType);
      return {
        empty: removableMembersOf(parsed, immutable),
        named: schemaMemberGuard(parsed, immutable),
        replaceable: replaceableKeysOf(parsed, immutable),
      };
    })
    .catch(() => undefined);
  // Only a schema that was read is kept: a failed lookup is retried next time.
  removableCache.set(resourceType, lookup);
  void lookup.then((found) => {
    if (found === undefined) removableCache.delete(resourceType);
  });
  return lookup;
}

/**
 * {@link removableMembersOf} over `resourceType`'s registry schema
 * (`DescribeType`, throttles retried), cached per type once it succeeds.
 * `undefined` when the schema cannot be read: the caller removes nothing.
 */
export function schemaRemovableMembers(resourceType: string): Promise<RemovableMember | undefined> {
  return schemaGuards(resourceType).then((guards) => guards?.empty);
}

/**
 * go-to-k/cdkd#8165: `schemaMemberGuard` (any optional member, never a
 * required, create-only, read-only or map-entry one) over the same cached
 * schema. `undefined` when the schema cannot be read: nothing is removed.
 */
export function schemaNamedRemovableMembers(
  resourceType: string
): Promise<RemovableMember | undefined> {
  return schemaGuards(resourceType).then((guards) => guards?.named);
}

/** go-to-k/cdkd#8168: `replaceableKeysOf` over the same cached schema; `undefined` when unreadable. */
export function schemaReplaceableKeys(resourceType: string): Promise<ReplaceableKey | undefined> {
  return schemaGuards(resourceType).then((guards) => guards?.replaceable);
}

/**
 * go-to-k/cdkd#8078 (the #6569 / #6676 / #7798 / #8033 class): the request
 * Cloud Control builds is `patch` applied on top of its read model, and a read
 * model may spell a member the template never declared as `[]` or `""`, at
 * any depth (a V2 CodePipeline's `Triggers[].GitConfiguration.PullRequest`
 * and `Push[].Branches.Excludes`). The service then refuses an update that
 * never mentioned the member. This returns `patch` plus a `remove` for every
 * such member, for every resource type, decided from PROVENANCE:
 *
 * - The member's value in the request model (`patch` applied to `liveModel`)
 *   is an empty list or an empty string. An empty map is NOT touched: its
 *   presence can switch a feature on, so it stays with the measured table
 *   (`cc-read-back-empty-keys.ts`) and the refusal retry.
 * - It is an OBJECT member (an array element is a value, never "not set", and
 *   removing one would shift its siblings' indices).
 * - No op of `patch` reaches it or lies below it: a value an op writes came
 *   from the desired bag, so it is declared, and it is sent as written. With
 *   `desiredIsReadBack` only an op's own path counts: a whole-object op's
 *   value is the read model, so a member below it is decided as any other
 *   (go-to-k/cdkd#8190, a StorageLens revert's `Include.Regions: []`) unless
 *   the live model holds it non-empty: that is the drift the revert undoes.
 *   Below an op, a member inside an array element is removed only when the
 *   live element at that index is the same (a reordered list is left alone).
 *   Nothing a helper marks as re-stating the live model is removed, in
 *   either mode (`carriedLivePaths`: the #6561 carry, the Classic ELB
 *   policy lists whose handler compares entries verbatim): a pruned one
 *   reads as a change to the handler (go-to-k/cdkd#8199: a 409 deleting an
 *   attached ELB policy).
 * - `removable` (the type's schema, {@link removableMembersOf}) names it an
 *   optional list or string member, not a map entry, a required member, or a
 *   create-only / read-only path.
 * - `desired` does not declare it. When `desiredIsReadBack` (a `drift
 *   --revert` bag is the AWS read-back, which carries every member), the same
 *   empty value there counts as undeclared too; on a deploy a declared `""` /
 *   `[]` is the template's and is sent, as CloudFormation sends it. A
 *   non-empty declared value is go-to-k/cdkd#8062's case and is left for the
 *   refusal to name. Array members are matched by index.
 * - No removal empties its object (`{}` can switch a feature on, #8579) unless `!keepObjects`.
 *
 * CloudFormation sends a handler the template alone, so a member no template
 * declares is never in its request; removing an empty one moves the request
 * toward that and drops no content AWS holds. A failed parse of the request
 * (`appliedModel`) returns `patch` unchanged.
 */
export function withUndeclaredEmptyMembersRemoved(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  removable: RemovableMember,
  desiredIsReadBack = false,
  keepObjects = true
): JsonPatchOp[] {
  if (liveModel === undefined || patch.length === 0) return [...patch];
  const sent = appliedModel(liveModel, patch);
  if (sent === undefined) return [...patch];
  // appliedModel parsed every op's path, so each parses here too.
  const opPaths = patch.map((op) => parsePointer(op.path)!);
  const removals: JsonPatchOp[] = [];
  // #8199: what a helper copied from the live model into an op (the #8138
  // kept ELB policies, the #6561 carry) is re-stated, never pruned.
  const restated = patch.flatMap((op) => carriedLivePaths(op));
  const walk = (node: unknown, tokens: readonly string[]): void => {
    if (Array.isArray(node)) {
      node.forEach((element, index) => walk(element, [...tokens, String(index)]));
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, child] of Object.entries(node)) {
      const at = [...tokens, key];
      // A read-back bag's op value is the read model too (#8190): only the
      // member at an op's own path is sent as written (the empty arm's check).
      if (!desiredIsReadBack && opPaths.some((op) => isPrefix(op, at))) continue;
      if (restated.some((path) => isPrefix(path, at))) continue;
      if (isUndeclarableEmpty(child)) {
        if (opPaths.some((op) => isPrefix(at, op))) continue;
        // A revert of a member AWS now holds non-empty sends its empty value.
        const held = valueAtIndexed(liveModel, at);
        if (held !== undefined && held !== null && !isUndeclarableEmpty(held)) continue;
        // Elements match by index: below an op, only through elements AWS holds unchanged.
        const moved = at.some((token, i) => {
          const element = at.slice(0, i + 1);
          return (
            /^\d+$/.test(token) &&
            opPaths.some((op) => op.length < element.length && isPrefix(op, element)) &&
            !isDeepStrictEqual(valueAtIndexed(sent, element), valueAtIndexed(liveModel, element))
          );
        });
        if (moved || !removable(at)) continue;
        const declared = valueAtIndexed(desired, at);
        if (declared === undefined || (desiredIsReadBack && isDeepStrictEqual(declared, child))) {
          removals.push({ op: 'remove', path: toPointer(at) });
        }
        continue;
      }
      walk(child, at);
    }
  };
  walk(sent, []);
  return [...patch, ...(keepObjects ? withoutParentEmptyingRemovals(sent, removals) : removals)];
}

/**
 * Run `send` (the update, through its wait when the caller passes one).
 * BEFORE the first send, `readLiveModel` is read and the patch takes
 * {@link withUndeclaredEmptyMembersRemoved}'s removals (go-to-k/cdkd#8078), so
 * every Cloud Control update and protection flip is built without the
 * undeclared empty members the read model holds; a failed read (`undefined`)
 * sends the patch as given. A refusal whose message names one of those
 * up-front removals (go-to-k/cdkd#8145: "Updates are not allowed for property
 * - AliasAttributes", an immutable member the schema leaves mutable and nobody
 * listed in `immutablePathsBeyondSchema` yet) re-sends without the named ones,
 * until none is named. On an empty-value refusal
 * {@link emptyMemberRetryPatch} accepts, re-send ONCE with the member removed;
 * the caller's `readLiveModel` reads afresh after a send. Every
 * other error, a failed read, and the retry's own refusal propagate as thrown;
 * a refusal declined because the template declares the member non-empty
 * (go-to-k/cdkd#8062) propagates with {@link declaredEmptyReadBackCause}
 * appended to its message.
 *
 * A refusal that arrives as the update's `FAILED` event comes after the
 * handler ran, and a handler may have applied other calls before the refused
 * one. The retry is still safe: the patch states end values (`add` /
 * `replace` / `remove` of the same members), so re-applying it over a
 * partially updated model converges on the same request, minus the empty
 * member; and the caller reads the live model AFRESH after an accepted write,
 * so the decision sees whatever the failed attempt left. Should an op no
 * longer apply to that model (a `remove` the first attempt already did), Cloud
 * Control refuses the retry and that refusal propagates: one retry, never a
 * guess.
 */
export async function sendWithEmptyKeyRetry<T>(args: {
  patch: readonly JsonPatchOp[];
  desired: Record<string, unknown>;
  /** The type whose schema decides what is removable; without it (or `removable`) nothing is. */
  resourceType?: string;
  /** Overrides {@link schemaRemovableMembers} (tests). */
  removable?: () => Promise<RemovableMember | undefined>;
  /** `desired` is the AWS read-back (`drift --revert`), not a template. */
  desiredIsReadBack?: boolean;
  send: (patch: readonly JsonPatchOp[]) => Promise<T>;
  readLiveModel: () => Promise<Record<string, unknown> | undefined>;
  onRetry: (refusals: readonly EmptyMemberRefusal[]) => void;
  /** A refusal named these up-front removals; the update is re-sent without them. */
  onRemovalRefused?: (paths: readonly string[]) => void;
  /** An unnamed refusal: re-sent once without every up-front removal (go-to-k/cdkd#8708). */
  onUpFrontRemovalsDropped?: (paths: readonly string[]) => void;
  onKeptUndeclaredRemoved?: (paths: readonly string[]) => void; // go-to-k/cdkd#8729
  /**
   * go-to-k/cdkd#8165: `desired` is the template's properties (a deploy or a
   * rollback replay), so a member it lacks is AWS-filled, and a refusal that
   * NAMES such a member is re-sent once without it. A `drift --revert` bag
   * (`desiredIsReadBack`) and a protection flip's `{}` never do.
   */
  retryNamedUndeclaredMembers?: boolean;
  /** Overrides {@link schemaNamedRemovableMembers} (tests). */
  namedRemovable?: () => Promise<RemovableMember | undefined>;
  /** The update is re-sent once without these named, undeclared members. */
  onNamedMemberRetry?: (paths: readonly string[]) => void;
  /** Overrides {@link schemaReplaceableKeys} (tests). */
  replaceable?: () => Promise<ReplaceableKey | undefined>;
  /** The update is re-sent once with these keys' declared spelling (go-to-k/cdkd#8168). */
  onDeclaredSpellingRetry?: (paths: readonly string[]) => void;
  /** A measured respelled key is sent up front as declared (go-to-k/cdkd#8168). */
  onDeclaredSpellingSent?: (paths: readonly string[]) => void;
  /** Measured feature keys the read model misstates go out as declared (go-to-k/cdkd#8579, #8800). */
  onFeatureKeysSent?: (ops: readonly JsonPatchOp[]) => void;
}): Promise<T> {
  const templateBag =
    args.retryNamedUndeclaredMembers === true &&
    args.desiredIsReadBack !== true &&
    args.resourceType !== undefined;
  args = withOffFeatureSettingsGuard(args, templateBag); // #8800: every send recomputes the removal
  let preRead: Record<string, unknown> | undefined;
  try {
    preRead = await args.readLiveModel();
  } catch {
    preRead = undefined;
  }
  // go-to-k/cdkd#8168: a measured key the read model respells goes out as the
  // template declares it, up front (a template bag only). It is part of the
  // base request: the #8145 loop below never drops it.
  const respelled = templateBag
    ? withMeasuredRespelledKeysDeclared(args.resourceType!, args.patch, args.desired, preRead)
    : args.patch;
  if (respelled !== args.patch) {
    args.onDeclaredSpellingSent?.(respelled.slice(args.patch.length).map((op) => op.path));
  }
  const base = templateBag
    ? withMeasuredFeatureKeysAsDeclared(args.resourceType!, respelled, args.desired, preRead)
    : respelled;
  if (base !== respelled) args.onFeatureKeysSent?.(base.slice(respelled.length));
  let patch = [...base];
  // Look up the schema only if a candidate exists, before the keep-back a narrower schema lifts (#8579).
  if (
    withUndeclaredEmptyMembersRemoved(
      patch,
      args.desired,
      preRead,
      () => true,
      args.desiredIsReadBack,
      false
    ).length > patch.length
  ) {
    const lookup =
      args.removable ??
      (args.resourceType === undefined
        ? undefined
        : () => schemaRemovableMembers(args.resourceType!));
    const removable = lookup === undefined ? undefined : await lookup();
    if (removable !== undefined) {
      patch = withUndeclaredEmptyMembersRemoved(
        base,
        args.desired,
        preRead,
        removable,
        args.desiredIsReadBack
      );
    }
  }
  // go-to-k/cdkd#8145: a removal this pass added that the refusal NAMES is
  // dropped and the update re-sent, once per named member, so a type whose
  // immutable member nobody has listed yet gets the pre-#8078 request back
  // instead of a failed deploy.
  let preRemovals = patch.slice(base.length);
  for (;;) {
    try {
      return await args.send(patch);
    } catch (error) {
      const named = removalsNamedIn(error, preRemovals);
      if (named.length === 0) {
        const empty = parseEmptyMemberRefusals(error) !== undefined; // #8729, #8708: unnamed refusals
        const fallbacks = unnamedRefusalFallbacks(error, empty, patch, preRemovals, base, args);
        return retryEmptyMemberRefusal(args, patch, error).catch(fallbacks);
      }
      preRemovals = preRemovals.filter((op) => !named.includes(op));
      patch = [...base, ...preRemovals];
      args.onRemovalRefused?.(named.map((op) => op.path));
    }
  }
}

/**
 * The removals of `candidates` whose member name `error`'s message spells as a
 * whole word (as the schema spells it, or camelCased as the service API does).
 */
function removalsNamedIn(error: unknown, candidates: readonly JsonPatchOp[]): JsonPatchOp[] {
  const message = refusalText(error);
  if (message === undefined || candidates.length === 0) return [];
  return candidates.filter((op) => {
    const tokens = parsePointer(op.path) ?? [];
    const name = [...tokens].reverse().find((t) => !/^\d+$/.test(t));
    return name !== undefined && nameSpelledIn(name, message);
  });
}

async function retryEmptyMemberRefusal<T>(
  args: {
    desired: Record<string, unknown>;
    resourceType?: string;
    desiredIsReadBack?: boolean;
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    readLiveModel: () => Promise<Record<string, unknown> | undefined>;
    onRetry: (refusals: readonly EmptyMemberRefusal[]) => void;
    retryNamedUndeclaredMembers?: boolean;
    namedRemovable?: () => Promise<RemovableMember | undefined>;
    onNamedMemberRetry?: (paths: readonly string[]) => void;
    replaceable?: () => Promise<ReplaceableKey | undefined>;
    onDeclaredSpellingRetry?: (paths: readonly string[]) => void;
  },
  patch: readonly JsonPatchOp[],
  error: unknown
): Promise<T> {
  const refusals = parseEmptyMemberRefusals(error);
  if (refusals === undefined) return retryNamedMemberRefusal(args, patch, error);
  let liveModel: Record<string, unknown> | undefined;
  try {
    liveModel = await args.readLiveModel();
  } catch {
    throw error;
  }
  const decision = decideEmptyMemberRetry(patch, args.desired, liveModel, refusals);
  // The empty-value shape matched, but the member holds a non-empty value (or
  // maps nowhere): the named-member retry, gated by its own (a)-(d), decides.
  if (decision === undefined) return retryNamedMemberRefusal(args, patch, error);
  if ('declaredEmpty' in decision) {
    // AWS's text stays first and whole; the same error object keeps its
    // name, fields and cause for every classifier downstream.
    try {
      (error as { message: string }).message += declaredEmptyReadBackCause(decision.declaredEmpty);
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw error;
  }
  args.onRetry(refusals);
  // go-to-k/cdkd#8168: the same single re-send carries the declared spelling
  // of each document the read model respells (an empty member it removes is
  // never a declared string, so the two never meet).
  const replaces = await respelledReplacesFor(args, patch, liveModel, error);
  if (replaces.length > 0) args.onDeclaredSpellingRetry?.(replaces.map((op) => op.path));
  return args.send([...decision.retry, ...replaces]);
}

/**
 * go-to-k/cdkd#8168: the `replace` ops re-sending every declared top-level
 * document string the read model respells ({@link respelledDocumentReplaces}),
 * or none. Gated as the #8165 retry: a template bag (never `drift --revert` or
 * a protection flip), a refusal ({@link refusalText}) of a value
 * ({@link isContentRefusalCode}), a read live model, and a readable schema.
 */
async function respelledReplacesFor(
  args: {
    desired: Record<string, unknown>;
    resourceType?: string;
    desiredIsReadBack?: boolean;
    retryNamedUndeclaredMembers?: boolean;
    replaceable?: () => Promise<ReplaceableKey | undefined>;
  },
  patch: readonly JsonPatchOp[],
  liveModel: Record<string, unknown> | undefined,
  error: unknown
): Promise<JsonPatchOp[]> {
  if (args.retryNamedUndeclaredMembers !== true || args.desiredIsReadBack === true) return [];
  if (liveModel === undefined || refusalText(error) === undefined) return [];
  if (!isContentRefusalCode((error as { ccErrorCode?: unknown }).ccErrorCode)) return [];
  const lookup =
    args.replaceable ??
    (args.resourceType === undefined ? undefined : () => schemaReplaceableKeys(args.resourceType!));
  const replaceable = lookup === undefined ? undefined : await lookup();
  return replaceable === undefined
    ? []
    : respelledDocumentReplaces(patch, args.desired, liveModel, replaceable);
}

/**
 * go-to-k/cdkd#8165: re-send ONCE without the undeclared, non-empty members
 * the refusal names ({@link namedMemberRetryPatch}), on the same refusal gate
 * as go-to-k/cdkd#8145 ({@link refusalText}: a synchronous
 * `ValidationException` or the update's `FAILED` event, never a timeout or an
 * interrupted wait). Only for a template bag (`retryNamedUndeclaredMembers`,
 * never `desiredIsReadBack`); the read model is read afresh (the failed
 * attempt may have written), and a failed read, an unreadable schema, or no
 * qualifying member propagates the refusal as it was. The re-send's own
 * refusal propagates: one retry, never a loop.
 *
 * go-to-k/cdkd#8168: the same re-send also carries, as a `replace` with the
 * template's value, every declared document string the read model respells
 * ({@link respelledDocumentReplaces}); AWS's text need not name it (Amplify's
 * "top level must be key value pairs" names nothing).
 */
async function retryNamedMemberRefusal<T>(
  args: {
    desired: Record<string, unknown>;
    resourceType?: string;
    desiredIsReadBack?: boolean;
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    readLiveModel: () => Promise<Record<string, unknown> | undefined>;
    retryNamedUndeclaredMembers?: boolean;
    namedRemovable?: () => Promise<RemovableMember | undefined>;
    onNamedMemberRetry?: (paths: readonly string[]) => void;
    replaceable?: () => Promise<ReplaceableKey | undefined>;
    onDeclaredSpellingRetry?: (paths: readonly string[]) => void;
  },
  patch: readonly JsonPatchOp[],
  error: unknown
): Promise<T> {
  if (args.retryNamedUndeclaredMembers !== true || args.desiredIsReadBack === true) throw error;
  const message = refusalText(error);
  if (message === undefined) throw error;
  // Only a refusal of a value: never a denial, throttle, timeout or fault.
  if (!isContentRefusalCode((error as { ccErrorCode?: unknown }).ccErrorCode)) throw error;
  let liveModel: Record<string, unknown> | undefined;
  try {
    liveModel = await args.readLiveModel();
  } catch {
    throw error;
  }
  const lookup =
    args.namedRemovable ??
    (args.resourceType === undefined
      ? undefined
      : () => schemaNamedRemovableMembers(args.resourceType!));
  const [removable, replaces] = await Promise.all([
    lookup?.(),
    respelledReplacesFor(args, patch, liveModel, error),
  ]);
  // go-to-k/cdkd#8168: ONE re-send carries both: the #8165 removals (members
  // the template never declared) and the declared spelling of every document
  // string the read model respells (keys the template declares). The two sets
  // are disjoint by provenance, and a string has no members to remove below it.
  const { desired, resourceType } = args;
  const retried =
    removable && namedMemberRetryPatch(patch, desired, liveModel, message, removable, resourceType);
  const removals = retried?.slice(patch.length) ?? [];
  if (removals.length === 0 && replaces.length === 0) throw error;
  const removed = removals.map((op) => op.path);
  const respelled = replaces.map((op) => op.path);
  if (removed.length > 0) args.onNamedMemberRetry?.(removed);
  if (respelled.length > 0) args.onDeclaredSpellingRetry?.(respelled);
  const retry = [...patch, ...removals, ...replaces];
  try {
    return await args.send(retry);
  } catch (retryError) {
    // The re-send's refusal propagates, carrying the first one: a coincidental
    // name match must not hide the original cause.
    const changes = [
      ...(removed.length > 0
        ? [`without ${removed.map((p) => displayIdent(p)).join(', ')} (go-to-k/cdkd#8165)`]
        : []),
      ...(respelled.length > 0
        ? [
            `with the template's ${respelled.map((p) => displayIdent(p)).join(', ')} (go-to-k/cdkd#8168)`,
          ]
        : []),
    ];
    try {
      (retryError as { message: string }).message +=
        `\ncdkd: this was a re-send ${changes.join(' and ')}; the first attempt was refused: ${message}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
}
