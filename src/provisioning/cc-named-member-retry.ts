import type { JsonPatchOp } from './json-patch-generator.js';
import {
  appliedModel,
  isPlainObject,
  isPrefix,
  parsePointer,
  toPointer,
} from './cc-patch-model.js';

/**
 * go-to-k/cdkd#8165 (the #6676 / #7237 / #8055 / #8078 class): Cloud Control
 * applies an update patch on top of the model its read handler returns, and
 * that model holds values AWS FILLED IN from a sibling the template declares (a
 * FARGATE job definition's `FargatePlatformConfiguration`, a provisioned
 * Keyspaces table's `WarmThroughput`, a gp2 volume's `Iops`). When the patch
 * changes or removes that sibling, the filled value rides along and the
 * service refuses it ("fargatePlatformConfiguration not applicable for EC2").
 * CloudFormation sends the template alone, so the filled value is never in
 * its request.
 *
 * This decides the one re-send for such a refusal from PROVENANCE plus AWS's
 * own words, not a type list: the members the refusal NAMES that the template
 * never declared.
 */

// The SDK / handler trailers after a service message: `(Service: X, Status
// Code: 400, Request ID: ...)`, `(SDK Attempt Count: 1)`, `(RequestToken: ...)`,
// a handler's `, RequestId: <id>`, and cdkd's own `[hint: ...]` (the 403 hint
// cloud-control/wait.ts appends). Their words are not the refusal's.
const TRAILERS = [
  /\((?:Service|SDK Attempt Count|RequestToken|HandlerErrorCode|Request ID)\b[^()]*\)/g,
  /\bRequest ?Id: [^\s,()]+/gi,
  /\[hint: [^\]]*\]/g,
];

/**
 * The handler error codes under which a refusal may be OF A MEMBER'S VALUE
 * (an ALLOWLIST, go-to-k/cdkd#8165 review): `InvalidRequest` (Batch's
 * "fargatePlatformConfiguration not applicable for EC2", measured) and
 * `GeneralServiceException` (a service's own 400 passed through). A
 * synchronous `ValidationException` carries no handler code and is allowed
 * too. Every other code (a denial, a throttle, a timeout, a stabilization,
 * service or tagging fault, a missing or conflicting resource, a create-only
 * change) is never retried: its text may name members by coincidence, and
 * removing one would not be the cure. A code the SDK adds later is refused
 * until a test classifies it.
 */
export const CONTENT_ERROR_CODES: ReadonlySet<string> = new Set([
  'GeneralServiceException',
  'InvalidRequest',
]);

/** Whether a refusal carrying handler error `code` may be retried. */
export function isContentRefusalCode(code: unknown): boolean {
  return (
    code === undefined ||
    code === null ||
    (typeof code === 'string' && CONTENT_ERROR_CODES.has(code))
  );
}

/** `message` without its SDK / handler trailers. */
function refusalWords(message: string): string {
  return TRAILERS.reduce((text, trailer) => text.replace(trailer, ' '), message);
}

/**
 * Whether `message` spells the schema member `name` as a whole word: as the
 * schema spells it, or camelCased as a service API does (`IPAddress` is
 * `ipAddress`, `AliasAttributes` `aliasAttributes`, `Iops` `iops`).
 */
export function nameSpelledIn(name: string, message: string): boolean {
  if (name === '') return false;
  const leadingCaps = /^[A-Z]+(?=[A-Z][a-z])/.exec(name)?.[0] ?? '';
  const spellings = new Set([
    name,
    name.charAt(0).toLowerCase() + name.slice(1),
    leadingCaps.toLowerCase() + name.slice(leadingCaps.length),
  ]);
  return [...spellings].some((s) =>
    new RegExp(`(?<![A-Za-z0-9_])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(
      message
    )
  );
}

/**
 * The words of a schema member name, digits not counted: `PlatformVersion` ->
 * 2, `IPAddress` -> 2, `Iops` -> 1, `Ipv6` -> 1.
 */
function wordCount(name: string): number {
  return (name.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+/g) ?? []).length;
}

/**
 * (a) Whether the refusal text names the member at `tokens`. A member whose
 * name is ONE word (`Value`, `Name`, `Type`, `Mode`, `Iops`) is also an
 * English word ("Invalid value for ..."), so it counts only when the text
 * also names its nearest named ancestor AND some ancestor's name is a
 * compound (two one-word names, "Invalid logging level", are still English);
 * a top-level one-word member never counts. A compound name
 * (`fargatePlatformConfiguration`, `platformVersion`) counts alone.
 */
function namedInRefusal(tokens: readonly string[], words: string): boolean {
  const name = tokens[tokens.length - 1]!;
  if (!nameSpelledIn(name, words)) return false;
  if (wordCount(name) >= 2) return true;
  const ancestors = tokens.slice(0, -1).filter((t) => !/^\d+$/.test(t));
  const parent = ancestors[ancestors.length - 1];
  return (
    parent !== undefined && nameSpelledIn(parent, words) && ancestors.some((a) => wordCount(a) >= 2)
  );
}

/**
 * Whether `desired` declares the member at `tokens` (array indices as digits).
 * Below an array, ANY element declaring it counts: the generator writes whole
 * top-level properties, so an untouched array the read model holds in a
 * different order than the template would otherwise misplace a declared
 * member under an index that lacks it.
 */
function declaredAnywhere(desired: unknown, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return desired !== undefined;
  if (desired === undefined) return false;
  if (Array.isArray(desired)) {
    if (!/^\d+$/.test(tokens[0]!)) return true; // a shape mismatch: something is declared
    return desired.some((element) => declaredAnywhere(element, tokens.slice(1)));
  }
  if (!isPlainObject(desired)) return true; // an ancestor is a scalar: declared there
  const [head, ...rest] = tokens as [string, ...string[]];
  return Object.hasOwn(desired, head) && declaredAnywhere(desired[head], rest);
}

/** Not "not set": `undefined`, `null`, `""`, `[]` and `{}` are each empty. */
function isNonEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

/**
 * The patch to re-send ONCE for a refused update, or `undefined` when the
 * refusal must propagate. It is `patch` plus a `remove` for every member of
 * the request model (`patch` applied to `liveModel`, the Cloud Control read
 * model) that meets ALL of:
 *
 * - (a) `message`, AWS's refusal text with its SDK trailers cut, NAMES it as
 *   a whole word ({@link nameSpelledIn}): a compound name alone, a one-word
 *   name only beside its nearest named ancestor's (`namedInRefusal`);
 * - (b) it holds a non-empty value and `desired` (the template's properties)
 *   does not declare it, under any element of an enclosing array: AWS filled
 *   it in (or it was set outside cdkd, which CloudFormation's template-only
 *   request would not carry either; the caller WARNS with each path). Empty
 *   values are the empty-member pass's (`withUndeclaredEmptyMembersRemoved`);
 * - (c) no op of `patch` writes it, an ancestor of it, or anything below it:
 *   a value an op writes is the template's;
 * - (d) `removable` (the type's schema) names it an optional member: never a
 *   required one, a map entry, or a create-only / read-only / known-immutable
 *   path.
 *
 * A member that qualifies is removed whole (nothing below it is examined); a
 * member that does not is descended into, through arrays, so a filled member
 * deeper down (`EcsProperties.TaskProperties[0].PlatformVersion`) is found.
 * Nothing qualifying, or a request that cannot be rebuilt, returns
 * `undefined`. The caller passes only a template bag (a deploy, a rollback replay): a
 * `drift --revert` bag is the AWS read-back (every member "declared") and a
 * protection flip's is empty (nothing provably undeclared), so neither
 * retries.
 */
export function namedMemberRetryPatch(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  message: string,
  removable: (tokens: readonly string[]) => boolean
): JsonPatchOp[] | undefined {
  if (liveModel === undefined) return undefined;
  const sent = appliedModel(liveModel, patch);
  if (sent === undefined) return undefined;
  const words = refusalWords(message);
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
      // (c) an op wrote this member or an ancestor: the whole value is declared.
      if (opPaths.some((op) => isPrefix(op, at))) continue;
      if (
        namedInRefusal(at, words) &&
        isNonEmpty(child) &&
        !opPaths.some((op) => isPrefix(at, op)) &&
        !declaredAnywhere(desired, at) &&
        removable(at)
      ) {
        removals.push({ op: 'remove', path: toPointer(at) });
        continue;
      }
      walk(child, at);
    }
  };
  walk(sent, []);
  return removals.length === 0 ? undefined : [...patch, ...removals];
}
