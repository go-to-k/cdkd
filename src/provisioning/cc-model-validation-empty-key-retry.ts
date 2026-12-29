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
import {
  createOnlyEmptyMemberCause,
  declaredEmptyReadBackCause,
  holdsMember,
  membersUnderCreateOnly,
  withAppendedCause,
} from './cc-create-only-empty-member.js';
export { declaredEmptyReadBackCause };
import { withoutParentEmptyingRemovals } from './cc-emptied-parent-removals.js';
import {
  withMeasuredFeatureKeysAsDeclared,
  withOffFeatureSettingsGuard,
} from './cc-read-model-omitted-enablers.js';
import {
  unreadDeclaredKeys,
  unreadDeclaredWarnings,
  type UnreadDeclaredInput,
} from './cc-unread-declared-keys.js';
import { sendWithDeclaredProperties } from './cc-required-member-retry.js';
import { isRefusal, refusalText } from './cc-up-front-removal-fallback.js';
import { throwIfDeadlineExpired } from '../deployment/resource-deadline.js';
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

export type EmptyShape = 'list' | 'map' | 'string' | 'null';

export type EmptyValueConstraint = 'minItems' | 'minLength' | 'minProperties' | 'pattern';

export interface EmptyValueRefusal {
  readonly key: string;
  readonly constraint: EmptyValueConstraint;
}

export interface EmptyMemberRefusal {
  readonly path: readonly string[];
  readonly exact: boolean;
  readonly empty: EmptyShape;
}

// Array indices and RFC 6901 escapes deliberately do not match, so they are never retried.
const REFUSAL = /^Model validation failed \(#((?:\/[A-Za-z_][A-Za-z0-9_]*)+): (.+)\)$/;

const CONSTRAINTS: ReadonlyArray<readonly [RegExp, EmptyValueConstraint]> = [
  [/^expected minimum item count: [1-9]\d*, found: 0$/, 'minItems'],
  [/^expected minLength: [1-9]\d*, actual: 0$/, 'minLength'],
  [/^expected minimum property count: [1-9]\d*, found: 0$/, 'minProperties'],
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

export function parseModelValidationRefusal(error: unknown): EmptyMemberRefusal | undefined {
  const found = matchModelValidation(error);
  return found === undefined
    ? undefined
    : { path: found.path, exact: true, empty: CONSTRAINT_SHAPE[found.constraint] };
}

export function parseEmptyValueRefusal(error: unknown): EmptyValueRefusal | undefined {
  const found = matchModelValidation(error);
  return found === undefined || found.path.length !== 1
    ? undefined
    : { key: found.path[0]!, constraint: found.constraint };
}

// Service validation text may be quoted inside `Resource handler returned message: "..."`, with
// SDK trailers.
const SERVICE_HEAD = /(?:^|: )("?)([1-9]\d*) validation errors? detected: /;
const SERVICE_ENTRY =
  /^Value (null|'\[\]'|'\{\}'|'') at '([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)' failed to satisfy constraint: (.+)$/s;
const LENGTH = /^Member must have length greater than or equal to [1-9]\d*$/;
const PATTERN = /^Member must satisfy regular expression pattern: .+$/s;
const NOT_NULL = /^Member must not be null$/;
const TRAILER =
  /\s*\((?:Service|SDK Attempt Count|RequestToken|HandlerErrorCode|Request ID)\b[^()]*\)\s*$/;

const TOKEN_SHAPE: Record<string, EmptyShape> = {
  null: 'null',
  "'[]'": 'list',
  "'{}'": 'map',
  "''": 'string',
};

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

function valueAt(root: unknown, tokens: readonly string[]): unknown {
  let node = root;
  for (const token of tokens) {
    if (node === undefined) return undefined;
    if (!isPlainObject(node)) return null;
    node = Object.hasOwn(node, token) ? node[token] : undefined;
  }
  return node;
}

export function emptyMemberRetryPatch(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  refusals: readonly EmptyMemberRefusal[]
): JsonPatchOp[] | undefined {
  const decision = decideEmptyMemberRetry(patch, desired, liveModel, refusals);
  return decision !== undefined && 'retry' in decision ? decision.retry : undefined;
}

function decideEmptyMemberRetry(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  refusals: readonly EmptyMemberRefusal[]
):
  | { retry: JsonPatchOp[]; members: string[][] }
  | { declaredEmpty: readonly string[] }
  | undefined {
  if (liveModel === undefined || refusals.length === 0) return undefined;
  const sent = appliedModel(liveModel, patch);
  if (sent === undefined) return undefined;
  const targets: Array<{ tokens: string[]; value: unknown }> = [];
  for (const refusal of refusals) {
    const target = resolveRefusal(sent, refusal);
    if (target === undefined) return undefined;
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
    if (at.length > tokens.length || (op.op !== 'add' && op.op !== 'replace')) return undefined;
    if (at.length === tokens.length) {
      // A `remove` of a member the read model lacks fails the whole patch (RFC 6902).
      if (!isDeepStrictEqual(op.value, value) || valueAt(liveModel, tokens) === undefined) {
        return undefined;
      }
      out = out.map((o, i) => (i === index ? { op: 'remove', path } : o));
      continue;
    }
    const pruned = structuredClone(op.value);
    const container = valueAt(pruned, tokens.slice(at.length, -1));
    const last = tokens[tokens.length - 1]!;
    if (!isPlainObject(container) || !isDeepStrictEqual(container[last], value)) return undefined;
    delete container[last];
    out = out.map((o, i) => (i === index ? { ...o, value: pruned } : o));
  }
  return { retry: out, members: targets.map((t) => t.tokens) };
}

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

export function describeRefusals(refusals: readonly EmptyMemberRefusal[]): string {
  return refusals.map((r) => `${r.path.join('.')} (${r.empty})`).join(', ');
}

/** By update() call: a confirmation re-run sends the same update again. */
const shownUnread = new WeakMap<object, Set<string>>();

export function retryDebugLogs(
  logicalId: string,
  log: (line: string) => void,
  warn: (line: string) => void = log,
  update: object = {}
): {
  onRetry: (refusals: readonly EmptyMemberRefusal[]) => void;
  onRemovalRefused: (paths: readonly string[]) => void;
  onNamedMemberRetry: (paths: readonly string[]) => void;
  onDeclaredSpellingRetry: (paths: readonly string[]) => void;
  onDeclaredSpellingSent: (paths: readonly string[]) => void;
  onFeatureKeysSent: (ops: readonly JsonPatchOp[]) => void;
  onUpFrontRemovalsDropped: (paths: readonly string[]) => void;
  onKeptUndeclaredRemoved: (paths: readonly string[]) => void;
  onExclusiveSiblingsRemoved: (paths: readonly string[]) => void;
  onDeclaredPropertiesSent: (keys: readonly string[]) => void;
  onUnreadDeclared: (input: UnreadDeclaredInput) => void;
} {
  return {
    ...keptUndeclaredLog(logicalId, warn),
    onUnreadDeclared: (input) => {
      const shown = shownUnread.get(update) ?? new Set<string>();
      shownUnread.set(update, shown);
      const provenOmitted = input.provenOmitted?.filter((key) => !shown.has(key));
      const unread = { ...input, provenOmitted };
      for (const line of unreadDeclaredWarnings(logicalId, unread)) {
        if (!shown.has(line)) warn(line);
        shown.add(line);
      }
      for (const key of unreadDeclaredKeys(unread)) shown.add(key);
    },
    onRetry: (refusals) =>
      log(
        `${logicalId}: the update was refused over read-back empty ${describeRefusals(refusals)}; re-sending it with those members removed (go-to-k/cdkd#7799, #8033)`
      ),
    onRemovalRefused: (paths) =>
      log(
        `${logicalId}: the update was refused over the removal of undeclared read-back empty ${paths.map((p) => displayIdent(p)).join(', ')}; re-sending it with those members kept (go-to-k/cdkd#8145)`
      ),
    onUpFrontRemovalsDropped: (paths) =>
      log(
        `${logicalId}: the update was refused without naming a member; re-sending it once keeping the read-back empty ${paths.map((p) => displayIdent(p)).join(', ')} (go-to-k/cdkd#8708)`
      ),
    onNamedMemberRetry: (paths) =>
      warn(
        `${logicalId}: the update was refused naming ${paths.map((p) => displayIdent(p)).join(', ')} or a member under them, which the template does not declare (AWS filled them in, or they were set outside cdkd); re-sending it once with those members removed, as CloudFormation's template-only request omits them (go-to-k/cdkd#8165)`
      ),
    onDeclaredPropertiesSent: (keys) =>
      log(
        `${logicalId}: the update was refused because Cloud Control's read model lacks a required member under ${keys.map((k) => displayIdent(k)).join(', ')}; re-sending it once with the template's value there, as CloudFormation's request carries it (go-to-k/cdkd#9628)`
      ),
    onDeclaredSpellingSent: (paths) =>
      log(
        `${logicalId}: ${paths.map((p) => displayIdent(p)).join(', ')} goes out as the template has it (its value, or omitted where undeclared), not as Cloud Control's read model spells it (go-to-k/cdkd#8168)`
      ),
    onFeatureKeysSent: (ops) =>
      log(
        `${logicalId}: ${ops.map((op) => `${op.op} ${displayIdent(op.path)}`).join(', ')} goes out as the template has it: Cloud Control's read model omits a declared enabler while its feature is off, or keeps an undeclared setting after it (go-to-k/cdkd#8579, #8800)`
      ),
    onDeclaredSpellingRetry: (paths) =>
      warn(
        `${logicalId}: the update was refused, and Cloud Control's read model spells ${paths.map((p) => displayIdent(p)).join(', ')} differently from the template; re-sending it once with the template's values, as CloudFormation's request carries them (go-to-k/cdkd#8168)`
      ),
  };
}

function isUndeclarableEmpty(value: unknown): boolean {
  return value === '' || (Array.isArray(value) && value.length === 0);
}

export type RemovableMember = (tokens: readonly string[]) => boolean;

/** Exclude createOnly, readOnly and immutable paths (AWS refuses them) and map entries. */
export function removableMembersOf(
  schema: unknown,
  immutable: ReadonlyArray<readonly string[]> = []
): RemovableMember {
  return schemaMemberGuard(schema, immutable, ['array', 'string']);
}

interface SchemaGuards {
  readonly empty: RemovableMember;
  readonly named: RemovableMember;
  readonly replaceable: ReplaceableKey;
}

const removableCache = new Map<string, Promise<SchemaGuards | undefined>>();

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
  removableCache.set(resourceType, lookup);
  void lookup.then((found) => {
    if (found === undefined) removableCache.delete(resourceType);
  });
  return lookup;
}

export function schemaRemovableMembers(resourceType: string): Promise<RemovableMember | undefined> {
  return schemaGuards(resourceType).then((guards) => guards?.empty);
}

export function schemaNamedRemovableMembers(
  resourceType: string
): Promise<RemovableMember | undefined> {
  return schemaGuards(resourceType).then((guards) => guards?.named);
}

export function schemaReplaceableKeys(resourceType: string): Promise<ReplaceableKey | undefined> {
  return schemaGuards(resourceType).then((guards) => guards?.replaceable);
}

/** Leave empty maps alone: presence can enable a feature. */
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
  const opPaths = patch.map((op) => parsePointer(op.path)!);
  const removals: JsonPatchOp[] = [];
  // Never prune values copied from the live model into an op: the handler reads that as a change.
  const restated = patch.flatMap((op) => carriedLivePaths(op));
  const walk = (node: unknown, tokens: readonly string[]): void => {
    if (Array.isArray(node)) {
      node.forEach((element, index) => walk(element, [...tokens, String(index)]));
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, child] of Object.entries(node)) {
      const at = [...tokens, key];
      if (!desiredIsReadBack && opPaths.some((op) => isPrefix(op, at))) continue;
      if (restated.some((path) => isPrefix(path, at))) continue;
      if (isUndeclarableEmpty(child)) {
        if (opPaths.some((op) => isPrefix(at, op))) continue;
        const held = valueAtIndexed(liveModel, at);
        if (held !== undefined && held !== null && !isUndeclarableEmpty(held)) continue;
        // Array elements match by index, so below an op descend only into elements AWS holds
        // unchanged.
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
 * Retry an empty-value refusal once only; safe after a FAILED event because the patch states end
 * values and the model is re-read.
 */
export async function sendWithEmptyKeyRetry<T>(args: {
  patch: readonly JsonPatchOp[];
  desired: Record<string, unknown>;
  resourceType?: string;
  removable?: () => Promise<RemovableMember | undefined>;
  desiredIsReadBack?: boolean;
  send: (patch: readonly JsonPatchOp[]) => Promise<T>;
  readLiveModel: () => Promise<Record<string, unknown> | undefined>;
  onRetry: (refusals: readonly EmptyMemberRefusal[]) => void;
  onRemovalRefused?: (paths: readonly string[]) => void;
  onUpFrontRemovalsDropped?: (paths: readonly string[]) => void;
  onKeptUndeclaredRemoved?: (paths: readonly string[]) => void;
  onExclusiveSiblingsRemoved?: (paths: readonly string[]) => void;
  onDeclaredPropertiesSent?: (keys: readonly string[]) => void;
  /** The template side of a drift revert, whose `desired` is a read-back. */
  declaredMembers?: Readonly<Record<string, unknown>> | undefined;
  declaredBag?: Readonly<Record<string, unknown>> | undefined;
  /** Template bags only: never for drift revert (read-back bag) or a protection flip. */
  retryNamedUndeclaredMembers?: boolean;
  namedRemovable?: () => Promise<RemovableMember | undefined>;
  onNamedMemberRetry?: (paths: readonly string[]) => void;
  replaceable?: () => Promise<ReplaceableKey | undefined>;
  onDeclaredSpellingRetry?: (paths: readonly string[]) => void;
  onDeclaredSpellingSent?: (paths: readonly string[]) => void;
  onFeatureKeysSent?: (ops: readonly JsonPatchOp[]) => void;
  /** Keys cdkd's own write proved the read model omits (`ccReadModelOmittedKeys`). */
  provenOmitted?: readonly string[] | undefined;
  onUnreadDeclared?: (input: UnreadDeclaredInput) => void;
}): Promise<T> {
  const templateBag =
    args.retryNamedUndeclaredMembers === true &&
    args.desiredIsReadBack !== true &&
    args.resourceType !== undefined;
  args = withOffFeatureSettingsGuard(args, templateBag);
  let preRead: Record<string, unknown> | undefined;
  try {
    preRead = await args.readLiveModel();
  } catch {
    preRead = undefined;
  }
  // Respelled keys belong to the base request: the removal-refusal loop must never drop them.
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
  let preRemovals = patch.slice(base.length);
  const kept: JsonPatchOp[] = [];
  // The refusal that kept naming a kept member, with what cdkd still removed when AWS gave it.
  let stalled: { error: unknown; removals: JsonPatchOp[] } | undefined;
  const answers = new Map<string, unknown>();
  // An error that is not AWS's verdict on the update, which may still run: nothing more is sent.
  let open: { error: unknown; message: string } | undefined;
  const send = async (ops: readonly JsonPatchOp[]): Promise<T> => {
    throwIfDeadlineExpired([...answers.values()].at(-1));
    try {
      return await args.send(ops);
    } catch (error) {
      answers.set(patchKey(ops), error);
      if (refusalText(error) === undefined) open = { error, message: (error as Error).message };
      throw error;
    }
  };
  const resend = async (
    error: unknown,
    removals: readonly JsonPatchOp[],
    ownOpsAsSent: boolean
  ) => {
    throwIfDeadlineExpired(error);
    const from = [...base, ...removals];
    const announcements: Array<() => void> = [];
    // A repeated request gets the answer AWS gave it, and is not sent or announced again.
    const guarded = async (ops: readonly JsonPatchOp[]): Promise<T> => {
      const announced = announcements.splice(0);
      if (open !== undefined) throw open.error;
      const key = patchKey(ops);
      if (answers.has(key)) throw answers.get(key);
      if (ownOpsAsSent && !base.every((op, i) => isDeepStrictEqual(op, ops[i]))) throw error;
      for (const announce of announced) announce();
      return send(ops);
    };
    const announcedWhenSent = Object.fromEntries(
      Object.entries(args).map(([name, hook]) => [
        name,
        typeof hook === 'function' && name.startsWith('on')
          ? (...of: unknown[]) => announcements.push(() => Reflect.apply(hook, args, of))
          : hook,
      ])
    ) as typeof args;
    const using = stalled === undefined ? args : { ...announcedWhenSent, send: guarded };
    const empty = parseEmptyMemberRefusals(error) !== undefined;
    const { resourceType } = using;
    const namedRemovable =
      using.namedRemovable ??
      (resourceType === undefined ? undefined : () => schemaNamedRemovableMembers(resourceType));
    const fallbacks = unnamedRefusalFallbacks(error, empty, from, removals, base, {
      ...using,
      ...(namedRemovable && { namedRemovable }),
    });
    return retryEmptyMemberRefusal(using, from, error)
      .catch(fallbacks)
      .catch((last: unknown) => sendWithDeclaredProperties(last, from, using));
  };
  // The engine classifies an error by its text too: only what AWS answered to it may stand there.
  const asAnswered = (thrown: unknown): unknown => {
    if (open === undefined) return thrown;
    try {
      (open.error as Error).message = open.message;
    } catch {
      // A frozen error: propagate it as it is.
    }
    return open.error;
  };
  let lastRefusal: unknown;
  let unread: UnreadDeclaredInput | undefined;
  if (templateBag && preRead !== undefined) {
    const { resourceType, desired, provenOmitted } = args;
    unread = { resourceType: resourceType!, patch: base, desired, live: preRead, provenOmitted };
  }
  for (;;) {
    throwIfDeadlineExpired(lastRefusal);
    if (unread !== undefined) args.onUnreadDeclared?.(unread);
    unread = undefined;
    try {
      return await send(patch);
    } catch (error) {
      const named = removalsNamedIn(error, preRemovals);
      // A member already kept is named again: another removal of ours causes it, so keep them all.
      if (named.length === 0 && isRefusal(error) && removalsNamedIn(error, kept).length > 0) {
        if (preRemovals.length > 0) stalled = { error, removals: preRemovals };
        named.push(...preRemovals);
      }
      if (named.length === 0) {
        const before = stalled;
        if (before === undefined) return resend(error, preRemovals, false);
        const own = refusalText(error);
        return resend(error, preRemovals, true).catch((last: unknown) => {
          if (refusalText(last) === undefined) throw asAnswered(last);
          // The retries this refusal got before cdkd sent the template's own patch.
          return resend(before.error, before.removals, false).catch((thrown: unknown) => {
            if (open !== undefined || own === undefined) throw asAnswered(thrown);
            if (!isRefusal(thrown) || (thrown as Error).message.includes(own)) throw thrown;
            throw withAppendedCause(thrown, `\ncdkd: the template's own patch was refused: ${own}`);
          });
        });
      }
      lastRefusal = error;
      kept.push(...named);
      preRemovals = preRemovals.filter((op) => !named.includes(op));
      patch = [...base, ...preRemovals];
      args.onRemovalRefused?.(named.map((op) => op.path));
    }
  }
}

/** The order of cdkd's own removals does not make another request. */
function patchKey(ops: readonly JsonPatchOp[]): string {
  return JSON.stringify(ops.map((op) => JSON.stringify(op)).sort());
}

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
  throwIfDeadlineExpired(error);
  const refusals = parseEmptyMemberRefusals(error);
  if (refusals === undefined) return retryNamedMemberRefusal(args, patch, error);
  let liveModel: Record<string, unknown> | undefined;
  try {
    liveModel = await args.readLiveModel();
  } catch {
    throw error;
  }
  const decision = decideEmptyMemberRetry(patch, args.desired, liveModel, refusals);
  if (decision === undefined) return retryNamedMemberRefusal(args, patch, error);
  if ('declaredEmpty' in decision) {
    throw withAppendedCause(error, declaredEmptyReadBackCause(decision.declaredEmpty));
  }
  const held = decision.members.filter((m) => holdsMember(liveModel, m));
  const fixed = await membersUnderCreateOnly(args.resourceType, held);
  if (fixed.length > 0) throw withAppendedCause(error, createOnlyEmptyMemberCause(fixed));
  args.onRetry(refusals);
  const replaces = await respelledReplacesFor(args, patch, liveModel, error);
  if (replaces.length > 0) args.onDeclaredSpellingRetry?.(replaces.map((op) => op.path));
  throwIfDeadlineExpired(error);
  return args.send([...decision.retry, ...replaces]);
}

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
  throwIfDeadlineExpired(error);
  try {
    return await args.send(retry);
  } catch (retryError) {
    if (retryError === error) throw error;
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
      // frozen error: throw as sent
    }
    throw retryError;
  }
}
