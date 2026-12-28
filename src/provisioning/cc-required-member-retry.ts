import { isDeepStrictEqual } from 'node:util';
import { throwIfDeadlineExpired } from '../deployment/resource-deadline.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import { displayIdent } from '../utils/display-safe.js';
import { movedPaths } from './cc-exclusive-sibling-retry.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import { isContentRefusalCode } from './cc-named-member-retry.js';
import {
  nestedCreateOnlyGaps,
  nestedReadOnlyGaps,
  withCarriedCreateOnlyMembers,
} from './cc-nested-create-only-patch.js';
import {
  appliedModel,
  isPlainObject,
  parsePointer,
  toPointer,
  valueAtIndexed,
  type Json,
} from './cc-patch-model.js';
import { refusalText } from './cc-up-front-removal-fallback.js';
import { immutablePathsBeyondSchema } from './cc-update-immutable-paths.js';
import { ccUpdateRefusedRows } from './cc-update-refused-members.js';
import { stringifyJsonProperties, stripNullValues } from './cloud-control/shared.js';
import { getCreateOnlyPropertyPaths } from './create-only-properties.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import { getReadOnlyPropertyPaths } from './read-only-properties.js';
import { isWriteOnlyKeyRefusedOnUpdate } from './write-only-refused-on-update.js';

const VIOLATIONS = /^Model validation failed \(([\s\S]*)\)/;
const VIOLATION = /^#\/([A-Za-z0-9_]+)(?:\/.*?)?: (.+)$/;
const TALLY = /^#(?:\/\S*)?: \d+ schema violations found$/;
const MISSING_MEMBER = /^required key \[[^\]]+\] not found/;

/**
 * The top-level properties the refusal finds a required member missing under. None when it also
 * names a violation elsewhere: a re-send would be refused over that one.
 */
export function topLevelKeysMissingAMember(error: unknown): string[] {
  if (!isContentRefusalCode((error as { ccErrorCode?: unknown } | null)?.ccErrorCode)) return [];
  const body = VIOLATIONS.exec(refusalText(error)?.split('\ncdkd:')[0] ?? '')?.[1];
  const lines = (body ?? '').split('\n').map((line) => line.trim());
  const found = lines
    .filter((line) => line !== '' && !TALLY.test(line))
    .map((line) => VIOLATION.exec(line));
  const missing = new Set(found.flatMap((m) => (m && MISSING_MEMBER.test(m[2]!) ? [m[1]!] : [])));
  return found.every((m) => m !== null && missing.has(m[1]!)) ? [...missing] : [];
}

/** Whether `held` has every declared member, whatever the order of a list and a scalar's spelling. */
function covers(held: unknown, declared: unknown): boolean {
  if (Array.isArray(declared)) {
    if (!Array.isArray(held)) return false;
    const free = [...(held as unknown[])];
    return declared.every((element) => {
      const at = free.findIndex((candidate) => covers(candidate, element));
      if (at !== -1) free.splice(at, 1);
      return at !== -1;
    });
  }
  if (isPlainObject(declared)) {
    return (
      isPlainObject(held) &&
      Object.entries(declared).every(([key, value]) => covers(valueAtIndexed(held, [key]), value))
    );
  }
  return typeof held !== 'object' && held !== undefined && String(held) === String(declared);
}

/**
 * The patch with each of `keys` written whole as the template declares it, or undefined when that
 * is not possible for all of them. `baseline` is the read-back a drift revert puts back.
 */
export function withDeclaredProperties(
  keys: readonly string[],
  input: {
    readonly patch: readonly JsonPatchOp[];
    readonly declared: Json;
    readonly live: Json | undefined;
    readonly baseline?: Json | undefined;
  }
): JsonPatchOp[] | undefined {
  const { declared, live, baseline } = input;
  const sent = live && appliedModel(live, input.patch);
  if (live === undefined || sent === undefined || keys.length === 0) return undefined;
  let patch = [...input.patch];
  for (const key of keys) {
    if (!Object.hasOwn(declared, key) || !Object.hasOwn(live, key)) return undefined;
    if (mentionsMask(declared[key]) || valueMentionsDynamicReference(declared[key])) {
      return undefined;
    }
    if (baseline !== undefined && !covers(baseline[key], declared[key])) return undefined;
    const on = patch.filter((op) => parsePointer(op.path)?.[0] === key);
    const below = on.filter((op) => parsePointer(op.path)!.length > 1);
    if (below.length < on.length) {
      // A deploy wrote the template's own value; a revert wrote the read-back, which AWS refused.
      if (baseline === undefined || on.length > 1 || on[0]!.op === 'remove') return undefined;
    }
    // An index is a position in the live list, not in the declared one.
    if (below.some((op) => parsePointer(op.path)!.some((token) => /^(?:\d+|-)$/.test(token)))) {
      return undefined;
    }
    const value = appliedModel({ [key]: declared[key] }, below)?.[key];
    if (value === undefined || isDeepStrictEqual(value, sent[key])) return undefined;
    patch = patch.filter((op) => !on.includes(op));
    patch.push({ op: 'replace', path: toPointer([key]), value });
  }
  return patch;
}

/** Never re-send a property AWS takes no update of, or one a measured row says a send harms. */
function neverResent(resourceType: string, key: string): boolean {
  return (
    isWriteOnlyKeyRefusedOnUpdate(resourceType, key) ||
    immutablePathsBeyondSchema(resourceType).some((path) => path.length === 1 && path[0] === key) ||
    ccUpdateRefusedRows(resourceType).some(
      (row) => row.kind === 'refused' && row.paths.some((path) => path[0] === key)
    )
  );
}

export interface DeclaredPropertyHooks {
  onDeclaredPropertiesSent?: (keys: readonly string[]) => void;
}

/**
 * Cloud Control validates the whole model it read, and a service can read back a list entry or an
 * object its own schema refuses. CloudFormation sends the template's value, so this does too, once,
 * after every other retry: `last` is what they ended with.
 */
export async function sendWithDeclaredProperties<T>(
  last: unknown,
  patch: readonly JsonPatchOp[],
  args: DeclaredPropertyHooks & {
    desired: Json;
    desiredIsReadBack?: boolean;
    /** On a drift revert `desired` is a read-back: what the record's template declares. */
    declaredBag?: Readonly<Json> | undefined;
    resourceType?: string;
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    readLiveModel: () => Promise<Json | undefined>;
  }
): Promise<T> {
  const { resourceType } = args;
  const revert = args.desiredIsReadBack === true;
  const keys = topLevelKeysMissingAMember(last);
  const source = revert ? args.declaredBag : args.desired;
  if (resourceType === undefined || source === undefined || keys.length === 0) throw last;
  if (keys.some((key) => !Object.hasOwn(source, key) || neverResent(resourceType, key))) throw last;
  const declared = revert
    ? stringifyJsonProperties(resourceType, stripNullValues(source) as Json)
    : source;
  let live: Json | undefined;
  let createOnly: ReadonlyArray<readonly string[]>;
  let readOnly: ReadonlyArray<readonly string[]> | undefined;
  try {
    [live, createOnly, readOnly] = await Promise.all([
      args.readLiveModel(),
      getCreateOnlyPropertyPaths(resourceType),
      getReadOnlyPropertyPaths(resourceType).then((paths) => paths?.map((p) => p.split('.'))),
    ]);
  } catch {
    throw last;
  }
  if (live === undefined || readOnly === undefined) throw last;
  const fixed = [...createOnly, ...readOnly].filter((path) => path.length === 1);
  if (fixed.some((path) => keys.includes(path[0]!))) throw last;
  const baseline = revert ? args.desired : undefined;
  const replaced = withDeclaredProperties(keys, { patch, declared, live, baseline });
  if (replaced === undefined) throw last;
  const own = replaced.slice(-keys.length);
  const gaps = [
    ...nestedCreateOnlyGaps(own, createOnly),
    ...nestedReadOnlyGaps(own, readOnly, declared),
  ];
  const retry = [
    ...replaced.slice(0, -keys.length),
    ...withCarriedCreateOnlyMembers(own, gaps, live),
  ];
  throwIfDeadlineExpired(last);
  args.onDeclaredPropertiesSent?.(keys);
  let result: T;
  try {
    result = await args.send(retry);
  } catch (retryError) {
    if (retryError === last) throw last;
    try {
      (retryError as { message: string }).message +=
        `\ncdkd: this was a re-send with the template's ${shown(keys)} (go-to-k/cdkd#9628); ` +
        `before it, the update was refused: ${refusalText(last)}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
  if (revert) await requireBaselineHeld(keys, appliedModel(live, patch)!, args.readLiveModel);
  return result;
}

/** The template can lack a member the baseline holds, so prove the re-send moved none. */
async function requireBaselineHeld(
  keys: readonly string[],
  before: Json,
  readLiveModel: () => Promise<Json | undefined>
): Promise<void> {
  const paths = keys.map((key) => toPointer([key]));
  const { moved, unread } = await movedPaths(paths, before, readLiveModel);
  if (moved.length === 0) return;
  throw markNonRetryable(
    new Error(
      `AWS accepted the revert only with the template's ${shown(keys)}, and ` +
        (unread
          ? `cdkd could not read whether AWS still holds the rest of the recorded value there. `
          : `AWS no longer holds the whole recorded value there. `) +
        `The other reverted values were applied. Run cdkd drift again to see what differs ` +
        `(go-to-k/cdkd#9628).`
    )
  );
}

function shown(keys: readonly string[]): string {
  return keys.map((key) => displayIdent(key)).join(', ');
}
