import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  sameScalarTextAt,
  scalarChildNode,
  scalarItemNode,
  type ScalarNode,
} from '../../../analyzer/drift-scalar-text.js';
import type { ScalarTypeTree } from '../../../provisioning/schema-scalar-coerce.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';
import { hasOwnKey, defineOwnKey } from '../../../utils/own-keys.js';
import { isPlainRecord } from './revert-merge.js';

type Paths = ReadonlyArray<readonly string[]>;

const present = (value: unknown): boolean => value !== undefined && value !== null;

export function unknownListPaths(unknownPaths: readonly string[]): Paths {
  return unknownPaths.filter((p) => p.split('.').includes('*')).map((p) => p.split('.'));
}

/**
 * Fill only provider-declared unreadable paths: an SDK read can return some schema write-only
 * members.
 */
export function sdkRevertFillPaths(
  paths: Paths,
  declaredUnknown: readonly string[],
  sendOnly: readonly string[] = []
): Paths {
  const declared = new Set(declaredUnknown);
  const extra = sendOnly
    .filter((p) => declared.has(p) && !paths.some((q) => q.join('.') === p))
    .map((p) => p.split('.'));
  return [...paths, ...extra].filter((path) => path.length > 1 && declared.has(path.join('.')));
}

export function withoutUnreadWriteOnlyLeaves(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  paths: Paths
): Record<string, unknown> {
  let out: unknown = baseline;
  for (const path of paths) {
    if (path.length === 0) continue;
    out = dropUnread(out, aws, path);
  }
  return out as Record<string, unknown>;
}

function dropUnread(node: unknown, read: unknown, path: readonly string[]): unknown {
  const [segment, ...rest] = path;
  if (segment === '*') {
    if (!Array.isArray(node)) return node;
    const readList = Array.isArray(read) ? read : [];
    let changed = false;
    const next = node.map((element, index) => {
      const dropped = dropUnread(element, readList[index], rest);
      if (dropped !== element) changed = true;
      return dropped;
    });
    return changed ? next : node;
  }
  if (!isPlainRecord(node) || !hasOwnKey(node, segment!)) return node;
  const readChild = isPlainRecord(read) && hasOwnKey(read, segment!) ? read[segment!] : undefined;
  if (rest.length === 0) {
    if (present(readChild)) return node;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node)) {
      if (key !== segment) defineOwnKey(out, key, node[key]);
    }
    return out;
  }
  const child = dropUnread(node[segment!], readChild, rest);
  if (child === node[segment!]) return node;
  const out: Record<string, unknown> = { ...node };
  defineOwnKey(out, segment!, child);
  return out;
}

export function sdkRevertWriteOnlyNames(
  properties: Record<string, unknown> | undefined,
  aws: Record<string, unknown>,
  paths: Paths,
  baseline: Record<string, unknown> = {},
  sendOnly: readonly string[] = []
): string[] {
  if (!isPlainRecord(properties)) return [];
  const blocked = blockedContainers(properties, paths, sendable);
  const names: string[] = [];
  for (const path of paths) {
    const name = path[0];
    if (name === undefined || names.includes(name)) continue;
    if (blocked.has(containerOf(path))) continue;
    const declared = valuesAt(properties, path);
    if (declared.length === 0 || !declared.every(sendable)) continue;
    if (valuesAt(aws, path).length > 0) continue;
    const parent = path.slice(0, -1);
    // Count the baseline container only inside a list or for a send-only path: filling a deleted
    // whole object would CREATE it around the credential.
    if (
      path.length > 1 &&
      valuesAt(aws, parent).length === 0 &&
      ((!path.includes('*') && !sendOnly.includes(path.join('.'))) ||
        valuesAt(baseline, parent).length === 0)
    ) {
      continue;
    }
    names.push(name);
  }
  return names;
}

export interface WriteOnlyGapsResult {
  desired: Record<string, unknown>;
  previous: Record<string, unknown>;
  skipped: string[];
}

export function withWriteOnlyGapsFilled(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  resolved: Record<string, unknown> | undefined,
  names: readonly string[],
  paths: Paths,
  unreadable: Paths = [],
  scalarTypes?: ScalarTypeTree
): WriteOnlyGapsResult {
  const skipped: string[] = [];
  if (names.length === 0 || !isPlainRecord(resolved)) return { desired, previous, skipped };
  const ignored = [...paths, ...unreadable];
  // Fill an object's write-only members all or none: e.g. Lambda `Code` without `S3ObjectVersion`
  // deploys the latest version.
  const blocked = blockedContainers(resolved, paths, wireSafe);
  let pair: Filled = { d: desired, p: previous, skipped: false };
  for (const path of paths) {
    if (path.length === 0 || !names.includes(path[0]!)) continue;
    if (blocked.has(containerOf(path))) {
      if (!skipped.includes(path[0]!)) skipped.push(path[0]!);
      continue;
    }
    const result = fill(
      pair.d,
      pair.p,
      resolved,
      path,
      ignored.filter((p) => p[0] === path[0]),
      false,
      scalarTypes
    );
    if (result.skipped && !skipped.includes(path[0]!)) skipped.push(path[0]!);
    pair = { d: result.d, p: result.p, skipped: false };
  }
  return {
    desired: pair.d as Record<string, unknown>,
    previous: pair.p as Record<string, unknown>,
    skipped,
  };
}

interface Filled {
  d: unknown;
  p: unknown;
  skipped: boolean;
}

function fill(
  d: unknown,
  p: unknown,
  t: unknown,
  path: readonly string[],
  writeOnly: Paths,
  nested = false,
  node: ScalarNode = undefined
): Filled {
  if (path.length === 0) {
    if (!present(t) || present(d) || present(p)) return { d, p, skipped: false };
    if (!wireSafe(t)) return { d, p, skipped: true };
    return { d: t, p: t, skipped: false };
  }
  const [segment, ...rest] = path;
  const below = writeOnly.filter((w) => w[0] === segment).map((w) => w.slice(1));
  if (segment === '*') {
    if (!Array.isArray(t) || !Array.isArray(d)) return { d, p, skipped: false };
    const items = scalarItemNode(node);
    const dPartners = pairItems(d, t, below, items);
    let skipped =
      dPartners.includes(undefined) &&
      t.some((item, k) => valuesAt(item, rest).length > 0 && !dPartners.includes(k));
    const pList = Array.isArray(p) ? p : undefined;
    const pPartners = pList ? pairItems(pList, t, below, items) : [];
    const nextP = pList ? [...pList] : undefined;
    let pChanged = false;
    const nextD = d.map((element, index) => {
      const k = dPartners[index];
      if (k === undefined) return element;
      const partner = t[k];
      const pIndex = pPartners.indexOf(k);
      const result = fill(
        element,
        pIndex === -1 ? undefined : pList![pIndex],
        partner,
        rest,
        below,
        true,
        items
      );
      if (result.skipped) skipped = true;
      if (nextP && pIndex !== -1 && result.p !== pList![pIndex]) {
        nextP[pIndex] = result.p;
        pChanged = true;
      }
      return result.d;
    });
    const dChanged = nextD.some((element, index) => element !== d[index]);
    return { d: dChanged ? nextD : d, p: pChanged ? nextP : p, skipped };
  }
  if (!isPlainRecord(t) || !hasOwnKey(t, segment!) || !isPlainRecord(d)) {
    return { d, p, skipped: false };
  }
  let pRecord = isPlainRecord(p) ? p : undefined;
  if (rest.length === 0 && nested) {
    // Fill only while the container still matches the template, so a credential never lands
    // somewhere `--accept` repointed.
    const shape = withoutPaths(t, writeOnly);
    if (!covers(shape, d, node)) return { d, p, skipped: present(t[segment!]) };
    if (pRecord && !covers(shape, pRecord, node)) pRecord = undefined;
  }
  const result = fill(
    hasOwnKey(d, segment!) ? d[segment!] : undefined,
    pRecord && hasOwnKey(pRecord, segment!) ? pRecord[segment!] : undefined,
    t[segment!],
    rest,
    below,
    true,
    scalarChildNode(node, segment!)
  );
  let nextD: unknown = d;
  if (result.d !== (hasOwnKey(d, segment!) ? d[segment!] : undefined) && result.d !== undefined) {
    nextD = { ...d };
    defineOwnKey(nextD as Record<string, unknown>, segment!, result.d);
  }
  let nextP: unknown = p;
  if (
    pRecord &&
    result.p !== (hasOwnKey(pRecord, segment!) ? pRecord[segment!] : undefined) &&
    result.p !== undefined
  ) {
    nextP = { ...pRecord };
    defineOwnKey(nextP as Record<string, unknown>, segment!, result.p);
  }
  return { d: nextD, p: nextP, skipped: result.skipped };
}

function pairItems(
  bag: readonly unknown[],
  template: readonly unknown[],
  writeOnly: Paths,
  node: ScalarNode
): Array<number | undefined> {
  const shapes = template.map((item) => withoutPaths(item, writeOnly));
  const candidates = bag.map((item) =>
    shapes.flatMap((shape, index) => (covers(shape, item, node) ? [index] : []))
  );
  return candidates.map((own) =>
    own.length === 1 && candidates.filter((c) => c.includes(own[0]!)).length === 1
      ? own[0]
      : undefined
  );
}

function withoutPaths(value: unknown, paths: Paths): unknown {
  if (paths.length === 0) return value;
  if (Array.isArray(value)) {
    const inner = paths.filter((p) => p[0] === '*').map((p) => p.slice(1));
    return value.map((item) => withoutPaths(item, inner));
  }
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const inner = paths.filter((p) => p[0] === key).map((p) => p.slice(1));
    if (inner.some((p) => p.length === 0)) continue;
    defineOwnKey(out, key, withoutPaths(value[key], inner));
  }
  return out;
}

function covers(template: unknown, actual: unknown, node: ScalarNode): boolean {
  if (isPlainRecord(template)) {
    return (
      isPlainRecord(actual) &&
      Object.keys(template).every(
        (key) =>
          hasOwnKey(actual, key) && covers(template[key], actual[key], scalarChildNode(node, key))
      )
    );
  }
  if (Array.isArray(template)) {
    const items = scalarItemNode(node);
    return (
      Array.isArray(actual) &&
      template.length === actual.length &&
      template.every((child, index) => covers(child, actual[index], items))
    );
  }
  return template === actual || sameScalarTextAt(template, actual, node);
}

function valuesAt(node: unknown, path: readonly string[]): unknown[] {
  if (path.length === 0) return present(node) ? [node] : [];
  const [segment, ...rest] = path;
  if (segment === '*') {
    return Array.isArray(node) ? node.flatMap((element) => valuesAt(element, rest)) : [];
  }
  if (!isPlainRecord(node) || !hasOwnKey(node, segment!)) return [];
  return valuesAt(node[segment!], rest);
}

function containerOf(path: readonly string[]): string | undefined {
  return path.length < 2 || path.includes('*') ? undefined : path.slice(0, -1).join('.');
}

function blockedContainers(
  bag: Record<string, unknown>,
  paths: Paths,
  ok: (value: unknown) => boolean
): Set<string | undefined> {
  const blocked = new Set<string | undefined>();
  for (const p of paths) {
    const container = containerOf(p);
    if (container !== undefined && !valuesAt(bag, p).every(ok)) blocked.add(container);
  }
  return blocked;
}

function sendable(value: unknown): boolean {
  return !holdsMaskLeaf(value) && !carriesIntrinsicObject(value);
}

function wireSafe(value: unknown): boolean {
  return sendable(value) && !carriesDynamicReference(value);
}

function carriesIntrinsicObject(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(carriesIntrinsicObject);
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))) return true;
  return Object.values(value).some(carriesIntrinsicObject);
}
