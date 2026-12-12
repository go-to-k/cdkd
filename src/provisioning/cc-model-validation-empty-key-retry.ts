import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';
import { displayIdent } from '../utils/display-safe.js';
import { describeTypeWithThrottleRetry, hasNoRegistrySchema } from './describe-type.js';
import { immutablePathsBeyondSchema } from './cc-update-immutable-paths.js';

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
 * `withUndeclaredEmptyMembersRemoved` (below, go-to-k/cdkd#8078) avoids the
 * refused round trip for an undeclared empty list or string of ANY type, and
 * `CC_READ_BACK_EMPTY_KEYS` (`cc-read-back-empty-keys.ts`) for a measured
 * empty map; this decides the same `remove` per refusal for what those leave
 * (a failed pre-send read, an empty map nobody measured). It re-sends
 * nothing declared (not go-to-k/cdkd#6684's general rule): the remove touches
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

type Json = Record<string, unknown>;

function isPlainObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function parsePointer(path: string): string[] | undefined {
  if (path === '') return [];
  if (!path.startsWith('/')) return undefined;
  return path
    .slice(1)
    .split('/')
    .map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function toPointer(tokens: readonly string[]): string {
  return tokens.map((t) => `/${t.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

/**
 * The model Cloud Control validated: `patch` applied to a copy of `live`.
 * Supports `add` / `replace` / `remove` on object members and array indices;
 * `undefined` when an op's parent is missing or an index is out of range (the
 * refusal is then not explainable from the request, so nothing is retried).
 */
function appliedModel(live: Json, patch: readonly JsonPatchOp[]): Json | undefined {
  const root = structuredClone(live);
  for (const op of patch) {
    const tokens = parsePointer(op.path);
    if (tokens === undefined || tokens.length === 0) return undefined;
    if (op.op !== 'add' && op.op !== 'replace' && op.op !== 'remove') return undefined;
    let parent: unknown = root;
    for (const token of tokens.slice(0, -1)) {
      if (Array.isArray(parent) && /^\d+$/.test(token)) parent = parent[Number(token)];
      else if (isPlainObject(parent) && Object.hasOwn(parent, token)) parent = parent[token];
      else return undefined;
    }
    const last = tokens[tokens.length - 1]!;
    const value = structuredClone(op.value);
    if (Array.isArray(parent)) {
      const index = last === '-' && op.op === 'add' ? parent.length : Number(last);
      if (!/^\d+$/.test(last) && last !== '-') return undefined;
      if (index > parent.length || (op.op !== 'add' && index >= parent.length)) return undefined;
      if (op.op === 'add') parent.splice(index, 0, value);
      else if (op.op === 'replace') parent[index] = value;
      else parent.splice(index, 1);
    } else if (isPlainObject(parent)) {
      // A member op is applied even where the read model lacks the member:
      // Cloud Control got as far as validating the request, so its model
      // held what it needed; only the refused member's value is decided on.
      if (op.op === 'remove') delete parent[last];
      else parent[last] = value;
    } else {
      return undefined;
    }
  }
  return root;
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

const isPrefix = (a: readonly string[], b: readonly string[]): boolean =>
  a.length <= b.length && a.every((t, i) => t === b[i]);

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

/** {@link sendWithEmptyKeyRetry}'s two retry callbacks, each writing one debug line to `log`. */
export function retryDebugLogs(
  logicalId: string,
  log: (line: string) => void
): {
  onRetry: (refusals: readonly EmptyMemberRefusal[]) => void;
  onRemovalRefused: (paths: readonly string[]) => void;
} {
  return {
    onRetry: (refusals) =>
      log(
        `${logicalId}: the update was refused over read-back empty ${describeRefusals(refusals)}; re-sending it with those members removed (go-to-k/cdkd#7799, #8033)`
      ),
    // go-to-k/cdkd#8145: a refusal named an up-front removal.
    onRemovalRefused: (paths) =>
      log(
        `${logicalId}: the update was refused over the removal of undeclared read-back empty ${paths.map((p) => displayIdent(p)).join(', ')}; re-sending it with those members kept (go-to-k/cdkd#8145)`
      ),
  };
}

/** An empty list or string: what a read model spells for "not set". */
function isUndeclarableEmpty(value: unknown): boolean {
  return value === '' || (Array.isArray(value) && value.length === 0);
}

/**
 * The value at `tokens` in `root`, through object members AND array indices;
 * `undefined` when the path does not exist, `null` when an ancestor is a
 * scalar (something is declared there, just not this shape).
 */
function valueAtIndexed(root: unknown, tokens: readonly string[]): unknown {
  let node = root;
  for (const token of tokens) {
    if (node === undefined) return undefined;
    if (Array.isArray(node)) {
      node = /^\d+$/.test(token) ? node[Number(token)] : undefined;
    } else if (isPlainObject(node)) {
      node = Object.hasOwn(node, token) ? node[token] : undefined;
    } else {
      return null;
    }
  }
  return node;
}

/** A schema path (`*` = any array index) and a model path, one a prefix of the other. */
function schemaPathOverlaps(schema: readonly string[], at: readonly string[]): boolean {
  const n = Math.min(schema.length, at.length);
  for (let i = 0; i < n; i++) {
    const s = schema[i]!;
    if (s !== at[i] && !(s === '*' && /^\d+$/.test(at[i]!))) return false;
  }
  return true;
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
  const root = isPlainObject(schema) ? schema : {};
  const definitions = isPlainObject(root['definitions']) ? root['definitions'] : {};
  const pointers = (key: string): string[][] =>
    (Array.isArray(root[key]) ? (root[key] as unknown[]) : [])
      .filter((p): p is string => typeof p === 'string' && p.startsWith('/properties/'))
      .map((p) => parsePointer(p.slice('/properties'.length))!);
  const guarded: ReadonlyArray<readonly string[]> = [
    ...pointers('createOnlyProperties'),
    ...pointers('readOnlyProperties'),
    ...immutable,
  ];
  const resolve = (node: unknown): unknown => {
    for (let hops = 0; hops < 32 && isPlainObject(node); hops++) {
      const ref = node['$ref'];
      if (typeof ref !== 'string' || !ref.startsWith('#/definitions/')) return node;
      node = definitions[ref.slice('#/definitions/'.length)];
    }
    return node;
  };
  const isType = (node: unknown, type: string): boolean =>
    isPlainObject(node) &&
    (node['type'] === type || (Array.isArray(node['type']) && node['type'].includes(type)));
  return (tokens) => {
    if (tokens.length === 0 || guarded.some((p) => schemaPathOverlaps(p, tokens))) return false;
    let node: unknown = { properties: root['properties'], required: root['required'] };
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (!isPlainObject(node)) return false;
      if (/^\d+$/.test(token) && isType(node, 'array')) {
        if (i === tokens.length - 1) return false; // an element, never a member
        node = resolve(node['items']);
        continue;
      }
      const properties = node['properties'];
      if (!isPlainObject(properties) || !Object.hasOwn(properties, token)) return false;
      if (i === tokens.length - 1) {
        const required = Array.isArray(node['required']) && node['required'].includes(token);
        const leaf = resolve(properties[token]);
        return !required && (isType(leaf, 'array') || isType(leaf, 'string'));
      }
      node = resolve(properties[token]);
    }
    return false;
  };
}

const removableCache = new Map<string, Promise<RemovableMember | undefined>>();

/** Test-only: forget the cached schemas. */
export function clearRemovableMembersCache(): void {
  removableCache.clear();
}

/**
 * {@link removableMembersOf} over `resourceType`'s registry schema
 * (`DescribeType`, throttles retried), cached per type once it succeeds.
 * `undefined` when the schema cannot be read: the caller removes nothing.
 */
export function schemaRemovableMembers(resourceType: string): Promise<RemovableMember | undefined> {
  if (hasNoRegistrySchema(resourceType)) return Promise.resolve(undefined);
  const cached = removableCache.get(resourceType);
  if (cached !== undefined) return cached;
  const lookup = Promise.resolve()
    .then(() => describeTypeWithThrottleRetry(resourceType))
    .then((response) => {
      const schema: unknown = response?.Schema;
      return typeof schema === 'string'
        ? removableMembersOf(
            JSON.parse(schema) as unknown,
            immutablePathsBeyondSchema(resourceType)
          )
        : undefined;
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
 *   from the desired bag, so it is declared, and it is sent as written.
 * - `removable` (the type's schema, {@link removableMembersOf}) names it an
 *   optional list or string member, not a map entry, a required member, or a
 *   create-only / read-only path.
 * - `desired` does not declare it. When `desiredIsReadBack` (a `drift
 *   --revert` bag is the AWS read-back, which carries every member), the same
 *   empty value there counts as undeclared too; on a deploy a declared `""` /
 *   `[]` is the template's and is sent, as CloudFormation sends it. A
 *   non-empty declared value is go-to-k/cdkd#8062's case and is left for the
 *   refusal to name. Array members are matched by index.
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
  desiredIsReadBack = false
): JsonPatchOp[] {
  if (liveModel === undefined || patch.length === 0) return [...patch];
  const sent = appliedModel(liveModel, patch);
  if (sent === undefined) return [...patch];
  // appliedModel parsed every op's path, so each parses here too.
  const opPaths = patch.map((op) => parsePointer(op.path)!);
  const removals: JsonPatchOp[] = [];
  const walk = (node: unknown, tokens: readonly string[]): void => {
    if (Array.isArray(node)) {
      node.forEach((element, index) => walk(element, [...tokens, String(index)]));
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, child] of Object.entries(node)) {
      const at = [...tokens, key];
      if (opPaths.some((op) => isPrefix(op, at))) continue;
      if (isUndeclarableEmpty(child)) {
        if (opPaths.some((op) => isPrefix(at, op))) continue;
        if (!removable(at)) continue;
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
  return [...patch, ...removals];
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
}): Promise<T> {
  let preRead: Record<string, unknown> | undefined;
  try {
    preRead = await args.readLiveModel();
  } catch {
    preRead = undefined;
  }
  let patch = [...args.patch];
  // The schema is looked up only when something could be removed. Without a
  // type, or without its schema, nothing is.
  if (
    withUndeclaredEmptyMembersRemoved(
      patch,
      args.desired,
      preRead,
      () => true,
      args.desiredIsReadBack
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
        args.patch,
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
  let preRemovals = patch.slice(args.patch.length);
  for (;;) {
    try {
      return await args.send(patch);
    } catch (error) {
      const named = removalsNamedIn(error, preRemovals);
      if (named.length === 0) return retryEmptyMemberRefusal(args, patch, error);
      preRemovals = preRemovals.filter((op) => !named.includes(op));
      patch = [...args.patch, ...preRemovals];
      args.onRemovalRefused?.(named.map((op) => op.path));
    }
  }
}

/**
 * AWS's own text of an update REFUSAL: Cloud Control's synchronous
 * `ValidationException`, or the handler's message in the update's `FAILED`
 * event with cdkd's `UPDATE failed for <logicalId>: ` prefix cut, so a logical
 * id never matches. `undefined` for anything else (a timeout, an abandoned or
 * interrupted wait, a missing request token): re-sending while the first
 * operation may still run would bury its error (go-to-k/cdkd#8145 review).
 */
function refusalText(error: unknown): string | undefined {
  const { name, message, ccOperation } = errorFields(error);
  if (message === undefined) return undefined;
  if (name === 'ValidationException') return message;
  if (name !== 'CloudControlOperationFailedError' || ccOperation !== 'UPDATE') return undefined;
  const cut = /^UPDATE failed for [^:\s]+: /.exec(message);
  return cut === null ? undefined : message.slice(cut[0].length);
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
    if (name === undefined || name === '') return false;
    // `IPAddress` is `ipAddress` in a service API, `AliasAttributes` `aliasAttributes`.
    const leadingCaps = /^[A-Z]+(?=[A-Z][a-z])/.exec(name)?.[0] ?? '';
    const spellings = new Set([
      name,
      name.charAt(0).toLowerCase() + name.slice(1),
      leadingCaps.toLowerCase() + name.slice(leadingCaps.length),
    ]);
    return [...spellings].some((s) =>
      new RegExp(
        `(?<![A-Za-z0-9_])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`
      ).test(message)
    );
  });
}

async function retryEmptyMemberRefusal<T>(
  args: {
    desired: Record<string, unknown>;
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    readLiveModel: () => Promise<Record<string, unknown> | undefined>;
    onRetry: (refusals: readonly EmptyMemberRefusal[]) => void;
  },
  patch: readonly JsonPatchOp[],
  error: unknown
): Promise<T> {
  const refusals = parseEmptyMemberRefusals(error);
  if (refusals === undefined) throw error;
  let liveModel: Record<string, unknown> | undefined;
  try {
    liveModel = await args.readLiveModel();
  } catch {
    throw error;
  }
  const decision = decideEmptyMemberRetry(patch, args.desired, liveModel, refusals);
  if (decision === undefined) throw error;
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
  return args.send(decision.retry);
}
