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
import { isSettledContentRefusal, refusalText } from './cc-up-front-removal-fallback.js';
import { immutablePathsBeyondSchema } from './cc-update-immutable-paths.js';
import { ccUpdateRefusedRows } from './cc-update-refused-members.js';
import { stringifyJsonProperties, stripNullValues } from './cloud-control/shared.js';
import { getCreateOnlyPropertyPaths } from './create-only-properties.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import { getReadOnlyPropertyPaths } from './read-only-properties.js';
import { getSettledWriteOnlyPropertyPaths } from './write-only-properties.js';
import { isWriteOnlyKeyRefusedOnUpdate } from './write-only-refused-on-update.js';

const VIOLATIONS = /^Model validation failed \(([\s\S]*)\)/;
const VIOLATION = /^#(\/[A-Za-z0-9_]+(?:\/.*?)?): (.+)$/;
const TALLY = /^#(?:\/\S*)?: \d+ schema violations found$/;
const MISSING_MEMBER = /^required key \[([^\]]+)\] not found/;

interface MissingMember {
  readonly path: string[];
  readonly member: string;
}

/**
 * Where the refusal finds a required member missing, as paths from the resource's properties. None
 * when it also names a violation elsewhere: a re-send would be refused over that one.
 */
export function missingMembers(error: unknown): MissingMember[] {
  if (!isContentRefusalCode((error as { ccErrorCode?: unknown } | null)?.ccErrorCode)) return [];
  const body = VIOLATIONS.exec(refusalText(error)?.split('\ncdkd:')[0] ?? '')?.[1];
  const found = (body ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !TALLY.test(line))
    .map((line) => {
      const match = VIOLATION.exec(line);
      const path = match && parsePointer(match[1]!);
      return path ? { path, member: MISSING_MEMBER.exec(match[2]!)?.[1] } : undefined;
    });
  const missing = found.flatMap((at) =>
    at?.member === undefined ? [] : [{ path: at.path, member: at.member }]
  );
  const keys = new Set(missing.map((at) => at.path[0]));
  return found.every((at) => at !== undefined && keys.has(at.path[0])) ? missing : [];
}

/** `value` without the list entries and members AWS refused, where they still lack the member. */
function withoutRefused(value: unknown, refused: readonly MissingMember[]): unknown {
  if (refused.length === 0) return value;
  const kept = (entries: Array<[string, unknown]>): Array<[string, unknown]> =>
    entries.flatMap(([key, child]) => {
      const below = refused
        .filter((at) => at.path[0] === key)
        .map((at) => ({ path: at.path.slice(1), member: at.member }));
      const lacks = below.some(
        (at) => at.path.length === 0 && isPlainObject(child) && !Object.hasOwn(child, at.member)
      );
      return lacks
        ? []
        : [
            [
              key,
              withoutRefused(
                child,
                below.filter((at) => at.path.length > 0)
              ),
            ],
          ];
    });
  if (Array.isArray(value)) {
    return kept((value as unknown[]).map((e, i) => [String(i), e])).map(([, e]) => e);
  }
  return isPlainObject(value) ? Object.fromEntries(kept(Object.entries(value))) : value;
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
 * is not possible for all of them. `baseline` is the read-back a drift revert puts back, which
 * the re-send must not lose: beside the template's value it may hold only what AWS `refused`.
 */
export function withDeclaredProperties(
  keys: readonly string[],
  input: {
    readonly patch: readonly JsonPatchOp[];
    readonly declared: Json;
    readonly live: Json | undefined;
    readonly baseline?: Json | undefined;
    readonly refused?: readonly MissingMember[];
  }
): JsonPatchOp[] | undefined {
  const { declared, live, baseline, refused = [] } = input;
  const sent = live && appliedModel(live, input.patch);
  if (live === undefined || sent === undefined || keys.length === 0) return undefined;
  let patch = [...input.patch];
  for (const key of keys) {
    if (!Object.hasOwn(declared, key) || !Object.hasOwn(live, key)) return undefined;
    if (mentionsMask(declared[key]) || valueMentionsDynamicReference(declared[key])) {
      return undefined;
    }
    if (baseline !== undefined) {
      const rest = withoutRefused(
        sent[key],
        refused
          .filter((at) => at.path[0] === key && at.path.length > 1)
          .map((at) => ({ path: at.path.slice(1), member: at.member }))
      );
      // Both ways: the resource can have changed since the baseline was compared.
      const same = covers(rest, declared[key]) && covers(declared[key], rest);
      if (!same || !covers(baseline[key], declared[key])) return undefined;
    }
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

function isWriteOnlyMember(resourceType: string, { path, member }: MissingMember): boolean {
  const at = [...path, member].map((token) => (/^\d+$/.test(token) ? '*' : token));
  return getSettledWriteOnlyPropertyPaths(resourceType).some((writeOnly) =>
    isDeepStrictEqual(writeOnly.slice(0, at.length), at)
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
  const missing = missingMembers(last);
  const keys = [...new Set(missing.map((at) => at.path[0]!))];
  const source = revert ? args.declaredBag : args.desired;
  if (resourceType === undefined || source === undefined || keys.length === 0) throw last;
  if (keys.some((key) => !Object.hasOwn(source, key) || neverResent(resourceType, key))) throw last;
  // A read leaves a write-only member out, so an entry without it can be one the record holds.
  if (revert && missing.some((at) => isWriteOnlyMember(resourceType, at))) throw last;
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
  const replaced = withDeclaredProperties(keys, {
    patch,
    declared,
    live,
    baseline,
    refused: missing,
  });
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
    if (retryError === last || !isSettledContentRefusal(retryError)) throw retryError;
    // The engine classifies an error by its text, so the first refusal's own words stay out.
    try {
      (retryError as { message: string }).message +=
        `
cdkd: this answers a re-send with the template's ${shown(keys)}, because what AWS read ` +
        `back there lacked a member it requires (go-to-k/cdkd#9628).`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
  if (revert) await requireBaselineHeld(keys, appliedModel(live, patch)!, args.readLiveModel);
  return result;
}

/** AWS can still drop or change what it was sent, so prove the baseline is there. */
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
        `The other reverted values were applied. The next drift check shows what differs ` +
        `(go-to-k/cdkd#9628).`
    )
  );
}

function shown(keys: readonly string[]): string {
  return keys.map((key) => displayIdent(key)).join(', ');
}
