/**
 * `cdkd drift`: the schema's write-only positions a read cannot return, on
 * every read route (go-to-k/cdkd#8427, go-to-k/cdkd#8428).
 *
 * No read returns a write-only value (an `authenticate-oidc` action's
 * `ClientSecret` under `DefaultActions.*.AuthenticateOidcConfig`), whichever
 * route read it: a Cloud Control read or an SDK provider's `readCurrentState`.
 * Two consumers need the gap closed:
 * - the comparison (`computeDriftChanges`, also `cdkd import`'s): a template
 *   baseline's declared value at such a position, which the read lacks, is not
 *   drift, and must not be printed by `drift --json`
 *   ({@link withoutUnreadWriteOnlyLeaves});
 * - an SDK-routed `drift --revert`: its update is built from the read, so a
 *   provider that sends a container whole (`ModifyListener`'s
 *   `DefaultActions`) would send it without the write-only member AWS needs
 *   ({@link withWriteOnlyGapsFilled}). The Cloud Control route grafts its own
 *   way (`revert-write-only.ts`), as its read-modify-write patch needs.
 *
 * Positions are the type's write-only paths as segments under `properties`
 * (`getSettledWriteOnlyPropertyPaths`), `*` for every list element.
 */
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';
import { hasOwnKey, defineOwnKey } from '../../../utils/own-keys.js';
import { isPlainRecord } from './revert-merge.js';

type Paths = ReadonlyArray<readonly string[]>;

const present = (value: unknown): boolean => value !== undefined && value !== null;

/**
 * Write-only paths an SDK provider's read DOES return, under another key: a
 * CloudFormation legacy spelling whose value the read reports in the current
 * one. Filling the template's legacy member into a container the read built
 * would send both spellings. Dotted, `*` for a list element.
 */
const SDK_READ_RESPELLED_WRITE_ONLY_PATHS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // The read reports `SourceSecurityGroupId`.
  ['AWS::EC2::SecurityGroup', new Set(['SecurityGroupIngress.*.SourceSecurityGroupName'])],
  [
    'AWS::S3::Bucket',
    new Set([
      // The read reports `Expiration` / `NoncurrentVersionExpiration` /
      // `NoncurrentVersionTransitions` / `Transitions`, and a replication
      // rule's prefix as its `Filter` when it has one.
      'LifecycleConfiguration.Rules.*.ExpiredObjectDeleteMarker',
      'LifecycleConfiguration.Rules.*.NoncurrentVersionExpirationInDays',
      'LifecycleConfiguration.Rules.*.NoncurrentVersionTransition',
      'LifecycleConfiguration.Rules.*.Transition',
      'ReplicationConfiguration.Rules.*.Prefix',
    ]),
  ],
]);

/** {@link SDK_READ_RESPELLED_WRITE_ONLY_PATHS}, for its staleness test. */
export function sdkReadRespelledWriteOnlyPaths(): ReadonlyMap<string, ReadonlySet<string>> {
  return SDK_READ_RESPELLED_WRITE_ONLY_PATHS;
}

/**
 * The write-only paths an SDK-routed revert fills ({@link withWriteOnlyGapsFilled}):
 * NESTED ones, a member of a container the provider may resend whole, minus
 * those the read reports under another key. A top-level write-only key the
 * read lacks was never sent by a revert, and is not now: the class is a
 * container sent without its member (go-to-k/cdkd#8427).
 */
export function sdkRevertFillPaths(resourceType: string, paths: Paths): Paths {
  const respelled = SDK_READ_RESPELLED_WRITE_ONLY_PATHS.get(resourceType);
  return paths.filter((path) => path.length > 1 && !respelled?.has(path.join('.')));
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
 * at and the read (`aws`) holds none at. Sendable: no redaction mask and no
 * intrinsic object (a `{{resolve:...}}` reference is sent as the revert
 * resolved it). Printed by the plan, so the confirmation names the write.
 */
export function sdkRevertWriteOnlyNames(
  properties: Record<string, unknown> | undefined,
  aws: Record<string, unknown>,
  paths: Paths
): string[] {
  if (!isPlainRecord(properties)) return [];
  const names: string[] = [];
  for (const path of paths) {
    const name = path[0];
    if (name === undefined || names.includes(name)) continue;
    const declared = valuesAt(properties, path);
    if (declared.length === 0 || !declared.every(sendable)) continue;
    if (valuesAt(aws, path).length > 0) continue;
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
 * where it holds the container too. A `*`
 * pairs `desired`'s items with the template's ({@link pairItems}), then
 * `previous`'s; an unmatched `desired` list is left as it is (`skipped`).
 * Never mutates its inputs; identity when nothing was filled.
 */
export function withWriteOnlyGapsFilled(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  resolved: Record<string, unknown> | undefined,
  names: readonly string[],
  paths: Paths
): WriteOnlyGapsResult {
  const skipped: string[] = [];
  if (names.length === 0 || !isPlainRecord(resolved)) return { desired, previous, skipped };
  let pair: Filled = { d: desired, p: previous, skipped: false };
  for (const path of paths) {
    if (path.length === 0 || !names.includes(path[0]!)) continue;
    const result = fill(
      pair.d,
      pair.p,
      resolved,
      path,
      paths.filter((p) => p[0] === path[0])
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
  writeOnly: Paths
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
    const dPartners = pairItems(d, t, below);
    if (!dPartners) return { d, p, skipped: true };
    const pList = Array.isArray(p) ? p : undefined;
    const pPartners = pList ? pairItems(pList, t, below) : undefined;
    let skipped = false;
    const nextP = pList ? [...pList] : undefined;
    let pChanged = false;
    const nextD = d.map((element, index) => {
      const partner = dPartners[index];
      const pIndex = pPartners ? pPartners.indexOf(partner) : -1;
      const result = fill(
        element,
        pIndex === -1 ? undefined : pList![pIndex],
        partner,
        rest,
        below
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
  const pRecord = isPlainRecord(p) ? p : undefined;
  const result = fill(
    hasOwnKey(d, segment!) ? d[segment!] : undefined,
    pRecord && hasOwnKey(pRecord, segment!) ? pRecord[segment!] : undefined,
    t[segment!],
    rest,
    below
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
 * For each item of `bag`, its partner in `template`, or `undefined` when the
 * lists do not match one to one: a template item partners a bag item when
 * every template leaf outside the write-only paths equals the bag's there,
 * scalars compared by their text (a template's `SessionTimeout: "604800"`
 * reads back as a number); keys only the bag holds (AWS defaults) are
 * ignored. Equal lengths and a unique partner both ways, never a guess.
 */
function pairItems(
  bag: readonly unknown[],
  template: readonly unknown[],
  writeOnly: Paths
): unknown[] | undefined {
  if (bag.length !== template.length) return undefined;
  const shapes = template.map((item) => withoutPaths(item, writeOnly));
  const partners: unknown[] = [];
  const used = new Set<number>();
  for (const item of bag) {
    const candidates = shapes
      .map((shape, index) => (covers(shape, item) ? index : -1))
      .filter((index) => index !== -1);
    if (candidates.length !== 1 || used.has(candidates[0]!)) return undefined;
    used.add(candidates[0]!);
    partners.push(template[candidates[0]!]);
  }
  return partners;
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

function covers(template: unknown, actual: unknown): boolean {
  if (isPlainRecord(template)) {
    return (
      isPlainRecord(actual) &&
      Object.keys(template).every(
        (key) => hasOwnKey(actual, key) && covers(template[key], actual[key])
      )
    );
  }
  if (Array.isArray(template)) {
    return (
      Array.isArray(actual) &&
      template.length === actual.length &&
      template.every((child, index) => covers(child, actual[index]))
    );
  }
  return scalarText(template) !== undefined
    ? scalarText(template) === scalarText(actual)
    : template === actual;
}

/** A string, number or boolean as text; `undefined` for anything else. */
function scalarText(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined;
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
