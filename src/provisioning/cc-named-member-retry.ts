import type { JsonPatchOp } from './json-patch-generator.js';
import { CC_TOP_LEVEL_REMOVALS, type CcRemovalMeasurement } from './cc-top-level-removals.js';
import {
  appliedModel,
  isPlainObject,
  isPrefix,
  parsePointer,
  toPointer,
} from './cc-patch-model.js';

const TRAILERS = [
  /\((?:Service|SDK Attempt Count|RequestToken|HandlerErrorCode|Request ID)\b[^()]*\)/g,
  /\bRequest ?Id: [^\s,()]+/gi,
  /\[hint: [^\]]*\]/g,
];

/**
 * Allowlist of handler codes that may refuse a member's value; other codes' text may name members
 * by coincidence.
 */
export const CONTENT_ERROR_CODES: ReadonlySet<string> = new Set([
  'GeneralServiceException',
  'InvalidRequest',
]);

export function isContentRefusalCode(code: unknown): boolean {
  return (
    code === undefined ||
    code === null ||
    (typeof code === 'string' && CONTENT_ERROR_CODES.has(code))
  );
}

export function refusalWords(message: string): string {
  return TRAILERS.reduce((text, trailer) => text.replace(trailer, ' '), message);
}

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

function wordCount(name: string): number {
  return (name.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+/g) ?? []).length;
}

/**
 * One-word member names are also English words: they count only beside a named ancestor, with some
 * ancestor name compound.
 */
export function namedInRefusal(tokens: readonly string[], words: string): boolean {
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
 * Below an array any element declaring it counts: the read model's element order may differ from
 * the template's.
 */
export function declaredAnywhere(desired: unknown, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return desired !== undefined;
  if (desired === undefined) return false;
  if (Array.isArray(desired)) {
    if (!/^\d+$/.test(tokens[0]!)) return true;
    return desired.some((element) => declaredAnywhere(element, tokens.slice(1)));
  }
  if (!isPlainObject(desired)) return true;
  const [head, ...rest] = tokens as [string, ...string[]];
  return Object.hasOwn(desired, head) && declaredAnywhere(desired[head], rest);
}

export function isNonEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

export function plainKeptRemoval(row: CcRemovalMeasurement): boolean {
  return (
    row.verdict === 'kept-cfn-parity' &&
    row.omitRemoval === undefined &&
    row.onlyWhileValue === undefined
  );
}

export function topLevelLiftable(
  resourceType: string | undefined,
  key: string,
  desired: Record<string, unknown>
): boolean {
  const row =
    resourceType === undefined ? undefined : CC_TOP_LEVEL_REMOVALS.get(resourceType)?.[key];
  if (row === undefined) return true;
  const declared = (k: string): boolean => desired[k] !== undefined && desired[k] !== null;
  return plainKeptRemoval(row) && !(row.onlyWhileUndeclared?.some(declared) ?? false);
}

/**
 * Remove the outermost undeclared ancestor: a partial subtree can be refused. `desired` is a template
 * bag: a drift revert calls this with its record's, through cc-exclusive-sibling-retry.ts.
 */
export function namedMemberRetryPatch(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  message: string,
  removable: (tokens: readonly string[]) => boolean,
  resourceType?: string
): JsonPatchOp[] | undefined {
  if (liveModel === undefined) return undefined;
  const sent = appliedModel(liveModel, patch);
  if (sent === undefined) return undefined;
  const words = refusalWords(message);
  const opPaths = patch.map((op) => parsePointer(op.path)!);
  const removals: JsonPatchOp[] = [];
  const walk = (
    node: unknown,
    tokens: readonly string[],
    undeclaredRoot: readonly string[] | undefined
  ): void => {
    if (Array.isArray(node)) {
      node.forEach((element, index) => walk(element, [...tokens, String(index)], undeclaredRoot));
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, child] of Object.entries(node)) {
      const at = [...tokens, key];
      if (opPaths.some((op) => isPrefix(op, at))) continue;
      const wholeUndeclared =
        isNonEmpty(child) &&
        !opPaths.some((op) => isPrefix(at, op)) &&
        !declaredAnywhere(desired, at) &&
        removable(at);
      const liftable = tokens.length > 0 || topLevelLiftable(resourceType, key, desired);
      const root = undeclaredRoot ?? (wholeUndeclared && liftable ? at : undefined);
      if (namedInRefusal(at, words) && wholeUndeclared) {
        if (root === undefined) continue;
        const path = toPointer(root);
        if (!removals.some((op) => op.path === path)) removals.push({ op: 'remove', path });
        continue;
      }
      walk(child, at, root);
    }
  };
  walk(sent, [], undefined);
  return removals.length === 0 ? undefined : [...patch, ...removals];
}
