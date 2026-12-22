import { TemplateParser } from './template-parser.js';

/** Display only: the broadening verdict and the secret check must read the resolved values. */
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
  const shownAs = new Map<string, unknown>();

  const walk = (tpl: unknown, resolved: unknown): unknown => {
    if (isIntrinsic(tpl)) {
      if (!readsChanging(tpl)) return resolved;
      if (isContainer(resolved)) {
        const branches = Object.hasOwn(tpl, 'Fn::If') ? ifBranches(tpl['Fn::If']) : [];
        const matching = branches.filter((b) => sameShape(b, resolved));
        return matching.length === 1 ? walk(matching[0], resolved) : resolved;
      }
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
    return readsChanging(tpl) && !isContainer(resolved) ? tpl : resolved;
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

  return { newValue: substitute(walk(template, resolvedNew)), oldValue: substitute(old) };
}

function isIntrinsic(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

function ifBranches(args: unknown): unknown[] {
  return Array.isArray(args) && args.length === 3 ? [args[1], args[2]] : [];
}

function sameShape(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length;
  return isPlainObject(a) && isPlainObject(b) && !isIntrinsic(a) && sameKeys(a, b);
}

function isContainer(value: unknown): boolean {
  return value !== null && typeof value === 'object';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameKeys(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k));
}
