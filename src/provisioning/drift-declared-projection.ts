import {
  isMaskLeaf,
  mentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import { sameScalarText } from '../analyzer/drift-scalar-text.js';

export type FilledDefault = (key: string, value: unknown) => boolean;

export function filledDefaultsFrom(
  table: Readonly<Record<string, readonly unknown[]>>
): FilledDefault {
  const matches: FilledDefault = (key, value) => {
    if (Object.hasOwn(table, key)) {
      const json = JSON.stringify(value);
      if (table[key]!.some((d) => JSON.stringify(d) === json)) return true;
    }
    return (
      isPlainObject(value) &&
      Object.keys(value).length > 0 &&
      Object.entries(value).every(([k, v]) => matches(k, v))
    );
  };
  return matches;
}

const NO_FILLED_DEFAULTS: FilledDefault = () => false;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lists are compared by position (readbacks keep sent order). */
export function projectOntoDeclared(
  declared: unknown,
  actual: unknown,
  isFilled: FilledDefault = NO_FILLED_DEFAULTS
): unknown {
  if (isPlainObject(declared) && isPlainObject(actual)) {
    const out: Record<string, unknown> = {};
    let changed = false;
    for (const [key, value] of Object.entries(actual)) {
      if (!Object.hasOwn(declared, key)) {
        if (isFilled(key, value)) {
          changed = true;
        } else {
          out[key] = value;
        }
        continue;
      }
      const projected = projectOntoDeclared(declared[key], value, isFilled);
      if (projected !== value) changed = true;
      out[key] = projected;
    }
    return changed ? out : actual;
  }
  if (Array.isArray(declared) && Array.isArray(actual)) {
    let changed = false;
    const out = actual.map((element: unknown, i) => {
      if (i >= declared.length) return element;
      const projected = projectOntoDeclared(declared[i], element, isFilled);
      if (projected !== element) changed = true;
      return projected;
    });
    return changed ? out : actual;
  }
  if (sameScalarText(declared, actual)) return declared;
  return actual;
}

function holdsUnsentValue(value: unknown): boolean {
  if (typeof value === 'string') return isMaskLeaf(value) || mentionsDynamicReference(value);
  if (Array.isArray(value)) return value.some(holdsUnsentValue);
  if (isPlainObject(value)) return Object.values(value).some(holdsUnsentValue);
  return false;
}

export function projectDeclaredDriftPair(
  keys: readonly string[],
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
  isFilled: FilledDefault = NO_FILLED_DEFAULTS,
  fillUnread = false
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  let nextBaseline = baseline;
  let nextAws = aws;
  for (const key of keys) {
    const declared = properties?.[key];
    if (declared === undefined || declared === null) continue;
    // A recorded {{resolve: or mask value was never sent, and drift --revert would send it
    // verbatim; complete such a baseline from the readback.
    const fallback = holdsUnsentValue(declared) ? aws[key] : declared;
    if (!Object.hasOwn(baseline, key) && fallback === undefined) continue;
    const baseValue = Object.hasOwn(baseline, key) ? baseline[key] : fallback;
    const projectedBase = projectOntoDeclared(declared, baseValue, isFilled);
    if (!Object.hasOwn(baseline, key) || projectedBase !== baseline[key]) {
      if (nextBaseline === baseline) nextBaseline = { ...baseline };
      nextBaseline[key] = projectedBase;
    }
    if (Object.hasOwn(aws, key)) {
      const projectedAws = projectOntoDeclared(declared, aws[key], isFilled);
      if (projectedAws !== aws[key]) {
        if (nextAws === aws) nextAws = { ...aws };
        nextAws[key] = projectedAws;
      }
    } else if (fillUnread && Object.hasOwn(nextBaseline, key)) {
      if (nextAws === aws) nextAws = { ...aws };
      nextAws[key] = nextBaseline[key];
    }
  }
  return { baseline: nextBaseline, aws: nextAws };
}

export function undeclaredDriftKeys(
  keys: readonly string[],
  properties: Record<string, unknown> | undefined
): string[] {
  if (properties === undefined || Object.keys(properties).length === 0) return [...keys];
  return keys.filter((key) => properties[key] === undefined || properties[key] === null);
}
