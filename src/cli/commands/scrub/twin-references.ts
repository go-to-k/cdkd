import {
  resolvedPlaintextOf,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction/pairs.js';
import {
  mentionsDynamicReference,
  mentionsMask,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { dynamicReferenceSpans } from '../../../deployment/secret-redaction/redact-path/reference-tokens.js';
import type { ResourceState } from '../../../types/state.js';
import { defineOwnKey, nullPrototypeRecord } from '../../../utils/own-keys.js';
import { effectiveIntrinsicKey } from './cross-stack-refusals.js';

/** In memory only: the bag holds this pass's plaintexts and must never be persisted. */
export function recordResolvedUnit(
  resolvedProps: Map<string, unknown>,
  logicalId: string,
  propertyName: string,
  value: unknown
): void {
  if (propertyName === '') {
    resolvedProps.set(logicalId, value);
    return;
  }
  let bag = resolvedProps.get(logicalId) as Record<string, unknown> | undefined;
  if (bag === undefined) {
    bag = nullPrototypeRecord();
    resolvedProps.set(logicalId, bag);
  }
  defineOwnKey(bag, propertyName, value);
}

export function withObservedTwinsPositioned(
  walked: ResourceState,
  stored: ResourceState,
  positionedProperties: unknown,
  secrets: RecordedSecretValues
): ResourceState {
  if (positionedProperties === undefined) return walked;
  if (stored.observedProperties === undefined || walked.observedProperties === undefined)
    return walked;
  const observed = positionTwinReferences(
    stored.observedProperties,
    walked.observedProperties,
    positionedProperties,
    secrets
  ) as Record<string, unknown>;
  return observed === walked.observedProperties
    ? walked
    : { ...walked, observedProperties: observed };
}

export function positionTwinReferences(
  stored: unknown,
  positioned: unknown,
  template: unknown,
  secrets: RecordedSecretValues,
  resolved?: unknown
): unknown {
  if (secrets.size === 0) return positioned;
  const plaintexts = [...secrets.keys()].filter((p) => p !== '');
  const walk = (s: unknown, p: unknown, t: unknown, r: unknown): unknown => {
    if (typeof t === 'string') {
      if (typeof s !== 'string' || typeof p !== 'string' || p === t) return p;
      return provenTemplateText(s, t, secrets, plaintexts) ? t : p;
    }
    if (Array.isArray(t)) {
      if (!Array.isArray(s) || !Array.isArray(p) || s.length !== t.length || p.length !== t.length)
        return p;
      let changed = false;
      const out = p.map((item, i) => {
        const ri = elementOf(r, t, i);
        if (!corroborates(s[i], t[i], ri, plaintexts)) return item;
        const next = walk(s[i], item, t[i], ri);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : p;
    }
    if (!isPlainRecord(t) || !isPlainRecord(s) || !isPlainRecord(p)) return p;
    let out: Record<string, unknown> | undefined;
    for (const key of Object.keys(t)) {
      if (!Object.hasOwn(s, key) || !Object.hasOwn(p, key)) continue;
      const next = walk(s[key], p[key], t[key], memberOf(r, t, key));
      if (next !== p[key]) {
        out ??= copyOwnKeys(p);
        defineOwnKey(out, key, next);
      }
    }
    return out ?? p;
  };
  return walk(stored, positioned, template, resolved);
}

function corroborates(s: unknown, t: unknown, r: unknown, plaintexts: readonly string[]): boolean {
  if (typeof t === 'string') {
    return typeof s === 'string' && (dynamicReferenceSpans(t).length > 0 || s === t);
  }
  if (Array.isArray(t)) {
    return (
      Array.isArray(s) &&
      s.length === t.length &&
      t.every((item, i) => corroborates(s[i], item, elementOf(r, t, i), plaintexts))
    );
  }
  if (isPlainRecord(t)) {
    if (isIntrinsicNode(t) && certainResolution(r, plaintexts) && sameValue(s, r)) return true;
    if (!isPlainRecord(s)) return false;
    const keys = Object.keys(t);
    return (
      keys.length === Object.keys(s).length &&
      keys.every(
        (key) =>
          Object.hasOwn(s, key) && corroborates(s[key], t[key], memberOf(r, t, key), plaintexts)
      )
    );
  }
  return Object.is(s, t);
}

/**
 * Matched by key presence, as resolveValue dispatches, so a sibling key never shifts the
 * alignment.
 */
function isIntrinsicNode(t: Record<string, unknown>): boolean {
  return effectiveIntrinsicKey(t) !== undefined;
}

function elementOf(r: unknown, t: readonly unknown[], i: number): unknown {
  return Array.isArray(r) && r.length === t.length ? r[i] : undefined;
}

function memberOf(r: unknown, t: Record<string, unknown>, key: string): unknown {
  if (isIntrinsicNode(t) || !isPlainRecord(r) || !Object.hasOwn(r, key)) return undefined;
  return r[key];
}

function certainResolution(r: unknown, plaintexts: readonly string[]): boolean {
  const leaves: string[] = [];
  if (r === undefined || !jsonLeaves(r, leaves)) return false;
  if (mentionsMask(r)) return false;
  return leaves.every(
    (leaf) => !mentionsDynamicReference(leaf) && !plaintexts.some((p) => leaf.includes(p))
  );
}

function jsonLeaves(value: unknown, into: string[]): boolean {
  if (typeof value === 'string') {
    into.push(value);
    return true;
  }
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => jsonLeaves(item, into));
  if (isPlainRecord(value)) {
    return Object.keys(value).every((key) => jsonLeaves(value[key], into));
  }
  return false;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(b)) {
    return Array.isArray(a) && a.length === b.length && b.every((item, i) => sameValue(a[i], item));
  }
  if (isPlainRecord(b)) {
    if (!isPlainRecord(a)) return false;
    const keys = Object.keys(b);
    return (
      keys.length === Object.keys(a).length &&
      keys.every((key) => Object.hasOwn(a, key) && sameValue(a[key], b[key]))
    );
  }
  return Object.is(a, b);
}

function provenTemplateText(
  value: string,
  text: string,
  secrets: RecordedSecretValues,
  plaintexts: readonly string[]
): boolean {
  const spans = dynamicReferenceSpans(text);
  let resolved = '';
  let cursor = 0;
  for (const { start, end } of spans) {
    const literal = text.slice(cursor, start);
    if (plaintexts.some((p) => literal.includes(p))) return false;
    const plaintext = resolvedPlaintextOf(secrets, text.slice(start, end));
    if (plaintext === undefined || !secrets.has(plaintext)) return false;
    resolved += literal + plaintext;
    cursor = end;
  }
  const tail = text.slice(cursor);
  if (plaintexts.some((p) => tail.includes(p))) return false;
  return resolved + tail === value;
}

function copyOwnKeys(bag: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> =
    Object.getPrototypeOf(bag) === null ? nullPrototypeRecord() : {};
  for (const key of Object.keys(bag)) defineOwnKey(copy, key, bag[key]);
  return copy;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
