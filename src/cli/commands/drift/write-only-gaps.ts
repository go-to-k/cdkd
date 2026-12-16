/**
 * `cdkd drift`: the schema's write-only positions a read cannot return, on
 * every read route (go-to-k/cdkd#8427, go-to-k/cdkd#8428).
 *
 * A Cloud Control read never returns a schema write-only value; an SDK
 * provider's read returns what its provider says it does, so a position it
 * cannot return is the provider's `getDriftUnknownPaths` entry, `*` for a list
 * element (an `authenticate-oidc` action's
 * `DefaultActions.*.AuthenticateOidcConfig.ClientSecret`). Two consumers need
 * those positions:
 * - the comparison (`computeDriftChanges`, also `cdkd import`'s): a declared
 *   value there is not drift and must not be printed by `drift --json`
 *   ({@link withoutUnreadWriteOnlyLeaves}, {@link unknownListPaths});
 * - an SDK-routed `drift --revert`: its update is built from the read, so a
 *   provider that sends a container whole (`ModifyListener`'s
 *   `DefaultActions`) would send it without the member AWS needs
 *   ({@link withWriteOnlyGapsFilled}). The Cloud Control route grafts its own
 *   way (`revert-write-only.ts`), as its read-modify-write patch needs.
 *
 * Paths are segments under `properties`, `*` for every list element.
 */
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  sameScalarTextAt,
  scalarChildNode,
  type ScalarNode,
} from '../../../analyzer/drift-scalar-text.js';
import type { ScalarTypeTree } from '../../../provisioning/schema-scalar-coerce.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';
import { hasOwnKey, defineOwnKey } from '../../../utils/own-keys.js';
import { isPlainRecord } from './revert-merge.js';

type Paths = ReadonlyArray<readonly string[]>;

const present = (value: unknown): boolean => value !== undefined && value !== null;

/**
 * The `*` paths among a provider's `getDriftUnknownPaths`, as segments: a
 * position inside a list its read cannot return, which no dotted ignore path
 * can name (the comparator's ignore never crosses a list). Left out of BOTH
 * comparison sides ({@link withoutUnreadWriteOnlyLeaves} against `{}`).
 */
export function unknownListPaths(unknownPaths: readonly string[]): Paths {
  return unknownPaths.filter((p) => p.split('.').includes('*')).map((p) => p.split('.'));
}

/**
 * The write-only paths an SDK-routed revert fills ({@link withWriteOnlyGapsFilled}):
 * the schema's NESTED write-only paths its provider declares its read cannot
 * return (`getDriftUnknownPaths`). Only the provider knows what its read
 * returns: an SDK read can carry a schema write-only member (S3's rule-level
 * `ExpiredObjectDeleteMarker`), or its current spelling, and filling the
 * template's value there would send it twice or hide a removal. A top-level
 * write-only key is never filled: the class is a container sent without its
 * member (go-to-k/cdkd#8427). `sendOnly` adds the provider's declared
 * send-only members (`getDriftSendOnlyPaths`), filled under the same rules.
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

/**
 * `baseline` without each write-only leaf whose position `aws` holds no value
 * at: a read cannot report one, so the baseline's value there is neither a
 * difference nor something to print. A list pairs element `i` with `aws`'s
 * element `i`, as the comparator does; an element `aws` lacks has nothing
 * there either. A position `aws` does hold a value at stays compared (an SDK
 * read that can return the member). `aws` is never changed; `baseline` is
 * returned by identity when nothing was dropped. Never mutates either.
 */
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

/**
 * The top-level keys an SDK-routed `drift --revert` fills write-only values
 * into ({@link withWriteOnlyGapsFilled}), in path order: a key holding a
 * write-only position the template (`properties`) declares a sendable value
 * at and the read (`aws`) holds none at, inside a container the read holds,
 * or, inside a list, the revert's baseline (the bag the fill writes into is
 * built from the read with the baseline's drifted subtrees laid over it: an
 * action deleted out of band comes back from the baseline). Sendable: no redaction mask and
 * no intrinsic object (a `{{resolve:...}}` reference is sent as the revert
 * resolved it). Printed by the plan, so the confirmation names the write.
 */
export function sdkRevertWriteOnlyNames(
  properties: Record<string, unknown> | undefined,
  aws: Record<string, unknown>,
  paths: Paths,
  baseline: Record<string, unknown> = {}
): string[] {
  if (!isPlainRecord(properties)) return [];
  const blocked = blockedContainers(properties, paths, sendable);
  const names: string[] = [];
  for (const path of paths) {
    const name = path[0];
    if (name === undefined || names.includes(name)) continue;
    // Filled together or not at all (withWriteOnlyGapsFilled, go-to-k/cdkd#8454).
    if (blocked.has(containerOf(path))) continue;
    const declared = valuesAt(properties, path);
    if (declared.length === 0 || !declared.every(sendable)) continue;
    if (valuesAt(aws, path).length > 0) continue;
    const parent = path.slice(0, -1);
    // The baseline's container counts only inside a list: an item the read
    // lost (an action deleted out of band) is resent whole with the list. A
    // whole object the read lacks (a deleted IAM login profile) would be
    // CREATED around the credential: that stays the provider's call.
    if (
      path.length > 1 &&
      valuesAt(aws, parent).length === 0 &&
      (!path.includes('*') || valuesAt(baseline, parent).length === 0)
    ) {
      continue;
    }
    names.push(name);
  }
  return names;
}

/** {@link withWriteOnlyGapsFilled}'s result. */
export interface WriteOnlyGapsResult {
  desired: Record<string, unknown>;
  previous: Record<string, unknown>;
  /**
   * Named keys a position of which could not be filled: the template value
   * there is a mask, an unresolved reference or an intrinsic, or a list's
   * elements could not be matched to the template's one by one. The caller
   * warns: AWS may refuse the update.
   */
  skipped: string[];
}

/**
 * An SDK-routed revert's desired and previous bags with the template's value
 * (`resolved`: the record's `properties` as the revert resolved them) put at
 * each write-only position of `names` that NEITHER bag holds a value at,
 * which is what a deploy's update sees on both sides. So a provider sending
 * the container whole sends the member AWS needs, and a provider diffing the
 * two sides sees no change at the position and sends nothing new for it. A
 * position either bag holds a value at is left alone: the read returned it,
 * or the baseline restores one.
 *
 * `paths` are the caller's choice ({@link sdkRevertFillPaths}); a path of
 * one segment fills a top-level key both sides lack. A container `desired`
 * lacks is never created below the top level; `previous` is filled only
 * where it holds the container too. The leaf's container must hold the
 * template's other members (`skipped` otherwise), and `previous`'s too or it
 * is left unfilled. A `*` pairs each `desired` item with a
 * template item ({@link pairItems}), and `previous`'s by the same template
 * item; an item with no unique partner is left as it is, `skipped` when a
 * template item holding a value there partners no `desired` item.
 * `unreadable` are the provider's other unknown paths, ignored by the match
 * like the filled ones. Never mutates its inputs; identity when nothing was
 * filled.
 */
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
  // What a match ignores: the filled positions, and every other position the
  // provider declares its read never returns (a send-only flag such as
  // `UseExistingClientSecret`, declared or not in the template).
  const ignored = [...paths, ...unreadable];
  // go-to-k/cdkd#8454: an object's write-only members are filled together or
  // not at all. One the template holds unsendable (a NoEcho mask, an
  // unresolved reference) would otherwise leave its siblings sent without it:
  // a Lambda `Code` uploading `S3Bucket` and `S3Key` without the declared
  // `S3ObjectVersion` deploys whatever version is latest.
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

/**
 * Fill `path` under (`d`, `p`) from `t`. `writeOnly` is every write-only path
 * relative to this level, so a list match ignores those leaves.
 */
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
    const items = scalarChildNode(node, '[]');
    const dPartners = pairItems(d, t, below, items);
    // A template item holding a value to fill that no desired item partners,
    // while some desired item stays unpaired (one removed and `--accept`ed
    // away sends nothing, so nothing can be refused).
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
    // The container of the leaf: filled only while it is the template's, every
    // other template member equal there, so a credential never lands in a
    // container an `--accept` pointed elsewhere (a Firehose destination's URL).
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

/**
 * For each item of `bag`, the index of its partner in `template`, or
 * `undefined`: a template item partners a bag item when every template leaf
 * outside the write-only paths equals the bag's there, a scalar the type's
 * schema types compared by its text (a template's `SessionTimeout: "604800"`
 * reads back as a number, go-to-k/cdkd#8430);
 * keys only the bag holds (AWS defaults) are ignored. Item by item, so an
 * `--accept`ed sibling item does not unpair the rest; a partner must be unique
 * both ways, never a guess.
 */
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
    const items = scalarChildNode(node, '[]');
    return (
      Array.isArray(actual) &&
      template.length === actual.length &&
      template.every((child, index) => covers(child, actual[index], items))
    );
  }
  return template === actual || sameScalarTextAt(template, actual, node);
}

/** Every value present at `path` under `node` (`*`: each list element). */
function valuesAt(node: unknown, path: readonly string[]): unknown[] {
  if (path.length === 0) return present(node) ? [node] : [];
  const [segment, ...rest] = path;
  if (segment === '*') {
    return Array.isArray(node) ? node.flatMap((element) => valuesAt(element, rest)) : [];
  }
  if (!isPlainRecord(node) || !hasOwnKey(node, segment!)) return [];
  return valuesAt(node[segment!], rest);
}

/** The dotted object holding a path's leaf; `undefined` for a top-level key or a list path (paired per item). */
function containerOf(path: readonly string[]): string | undefined {
  return path.length < 2 || path.includes('*') ? undefined : path.slice(0, -1).join('.');
}

/**
 * The objects (outside lists) holding a write-only member `bag` declares a
 * value at that is not `ok`: their write-only members are filled together or
 * not at all (go-to-k/cdkd#8454).
 */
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

/** No redaction mask, no intrinsic object; a dynamic reference resolves at the revert. */
function sendable(value: unknown): boolean {
  return !holdsMaskLeaf(value) && !carriesIntrinsicObject(value);
}

/** The value as resolved for the wire: no mask, no surviving reference, no intrinsic. */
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
