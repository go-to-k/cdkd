import { TemplateParser } from './template-parser.js';

/**
 * The two sides the security diff compares for a property the diff marked
 * `newValueKnownAfterDeploy` (go-to-k/cdkd#6078, go-to-k/cdkd#7804).
 *
 * Such a row's `newValue` was resolved against a resource this deploy
 * replaces or updates, so a reference to that resource holds its CURRENT
 * physical id or ARN, which the deploy will not write. On the new side each
 * reference to a changing resource is put back as the template's intrinsic
 * (the IAM table prints `${Gh}`, as the AWS CDK CLI does), and every other
 * value stays resolved, so a mapping lookup or a parameter still reads as
 * what it resolved to.
 *
 * On the old side every value EQUAL to one of those stale resolutions becomes
 * the same intrinsic: it was that resource's current value there too. One
 * intrinsic per stale value on both sides (a `Ref` and a `GetAtt` that
 * resolved alike share the first one's spelling) keeps every equality between
 * the two sides as it was, so the broadening verdict does not move; only the
 * printed values do.
 *
 * Where the template and resolved shapes differ (an `Fn::If` that resolved to
 * `AWS::NoValue` inside a list), the new side becomes the template value whole
 * when it reads a changing resource.
 */
export function pendingReferenceSides(
  template: unknown,
  resolvedNew: unknown,
  old: unknown,
  changing: ReadonlySet<string>
): { newValue: unknown; oldValue: unknown } {
  const parser = new TemplateParser();
  const readsChanging = (value: unknown): boolean => {
    for (const id of parser.extractReferences(value)) if (changing.has(id)) return true;
    return false;
  };
  // Stale resolved value (as JSON) -> the intrinsic it is shown as.
  const shownAs = new Map<string, unknown>();

  const walk = (tpl: unknown, resolved: unknown): unknown => {
    if (isIntrinsic(tpl)) {
      if (!readsChanging(tpl)) return resolved;
      if (resolved === undefined) return tpl;
      const key = JSON.stringify(resolved);
      if (!shownAs.has(key)) shownAs.set(key, tpl);
      return shownAs.get(key);
    }
    if (Array.isArray(tpl) && Array.isArray(resolved) && tpl.length === resolved.length) {
      return tpl.map((t, i) => walk(t, resolved[i]));
    }
    if (isPlainObject(tpl) && isPlainObject(resolved) && sameKeys(tpl, resolved)) {
      return Object.fromEntries(Object.keys(tpl).map((k) => [k, walk(tpl[k], resolved[k])]));
    }
    // A leaf, or shapes that do not line up.
    return readsChanging(tpl) ? tpl : resolved;
  };

  const substitute = (value: unknown): unknown => {
    if (value === undefined) return value;
    const key = JSON.stringify(value);
    if (shownAs.has(key)) return shownAs.get(key);
    if (Array.isArray(value)) return value.map(substitute);
    if (isPlainObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
    }
    return value;
  };

  const newValue = walk(template, resolvedNew);
  return { newValue, oldValue: substitute(old) };
}

/** `{ Ref: ... }` or a single `Fn::*` key: one intrinsic call. */
function isIntrinsic(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameKeys(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k));
}
