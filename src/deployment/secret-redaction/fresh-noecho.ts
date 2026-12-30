import { type RecordedSecretValues, SECRET_MASK } from './pairs.js';
import {
  freshNoEchoValuesOf,
  isMaskOnlyPlaintext,
  isNoEchoParameterPlaintext,
  type WalkedContainers,
  containmentValuesOf,
} from './mask-only.js';
import { MIN_NEEDLE_LENGTH, isDynamicReferenceString } from './rules.js';
import { resolvableReferenceSpans } from './anchors.js';
import { isOrdinaryDate } from './redact-path.js';
import { physicalNameCopiesOf, physicalNameSpans } from './physical-name-copies.js';

export function embedsFreshNoEchoValue(
  text: string,
  secrets: RecordedSecretValues,
  freshClass?: FreshNoEchoClass
): boolean {
  const fresh = freshNoEchoValuesOf.get(secrets);
  if (fresh === undefined) return false;
  for (const value of fresh) {
    if (
      freshClass !== undefined &&
      isNoEchoParameterPlaintext(secrets, value) !== (freshClass === 'parameter')
    ) {
      continue;
    }
    if (isMaskOnlyPlaintext(secrets, value) && text.includes(value)) return true;
  }
  return false;
}

/**
 * The mask identifies nothing: two masked bags comparing equal does not prove the NoEcho value is
 * unchanged.
 */
export function carriesFreshNoEchoValue(
  value: unknown,
  secrets: RecordedSecretValues,
  freshClass?: FreshNoEchoClass
): boolean {
  const isFresh = freshNoEchoLeafTest(secrets, freshClass);
  if (isFresh === undefined) return false;
  const seen: WalkedContainers = new Set();
  const walk = (node: unknown): boolean => {
    if (typeof node === 'string') return isFresh(node);
    if (node === null || typeof node !== 'object') return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) return node.some((item) => walk(item));
    return Object.values(node as Record<string, unknown>).some((child) => walk(child));
  };
  return walk(value);
}

export interface FreshNoEchoLeaf {
  readonly path: readonly (string | number)[];
  readonly plaintext: unknown;
}

export type FreshNoEchoClass = 'parameter' | 'other';

/**
 * Use an ancestor set, not visited-once: a shared container must be walked at every position or it
 * goes unchecked against AWS.
 */
export function freshNoEchoLeafPositions(
  value: unknown,
  secrets: RecordedSecretValues,
  freshClass?: FreshNoEchoClass
): FreshNoEchoLeaf[] {
  const isFresh = freshNoEchoLeafTest(secrets, freshClass);
  if (isFresh === undefined) return [];
  const leaves: FreshNoEchoLeaf[] = [];
  const ancestors: WalkedContainers = new Set();
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (typeof node === 'string') {
      if (isFresh(node)) {
        leaves.push({ path, plaintext: node });
      }
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (ancestors.has(node)) return;
    ancestors.add(node);
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, [...path, index]));
    } else {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        walk(child, [...path, key]);
      }
    }
    ancestors.delete(node);
  };
  walk(value, []);
  return leaves;
}

function freshNoEchoLeafTest(
  secrets: RecordedSecretValues,
  freshClass?: FreshNoEchoClass
): ((leaf: string) => boolean) | undefined {
  const all = freshNoEchoValuesOf.get(secrets);
  if (all === undefined || all.size === 0) return undefined;
  const fresh =
    freshClass === undefined
      ? all
      : new Set(
          [...all].filter(
            (value) => isNoEchoParameterPlaintext(secrets, value) === (freshClass === 'parameter')
          )
        );
  if (fresh.size === 0) return undefined;
  const needles = containmentNeedlesOf(secrets).filter((needle) => fresh.has(needle));
  return (leaf) =>
    (fresh.has(leaf) && isMaskOnlyPlaintext(secrets, leaf)) ||
    (leaf !== SECRET_MASK && embedsNeedleOutsideReferences(leaf, needles, secrets));
}

function containmentNeedlesOf(secrets: RecordedSecretValues): string[] {
  const values = containmentValuesOf.get(secrets);
  if (values === undefined || values.size === 0) return [];
  const needles: string[] = [];
  for (const value of values) {
    if (value.length >= MIN_NEEDLE_LENGTH && isMaskOnlyPlaintext(secrets, value)) {
      needles.push(value);
    }
  }
  return needles;
}

export function isStrictlyInsideASpan(
  spans: ReadonlyArray<{ start: number; end: number }>,
  start: number,
  end: number
): boolean {
  return spans.some(
    (span) => span.start <= start && end <= span.end && (span.start !== start || span.end !== end)
  );
}

function embedsNeedleOutsideReferences(
  leaf: string,
  needles: readonly string[],
  secrets: RecordedSecretValues
): boolean {
  return needleOccurrencesOutsideReferences(leaf, needles, secrets, true).length > 0;
}

function needleOccurrencesOutsideReferences(
  leaf: string,
  needles: readonly string[],
  secrets: RecordedSecretValues,
  first: boolean
): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  let spans: Array<{ start: number; end: number }> | undefined;
  let names: Array<{ start: number; end: number }> | undefined;
  for (const needle of needles) {
    for (let at = leaf.indexOf(needle); at >= 0; at = leaf.indexOf(needle, at + 1)) {
      spans ??= isDynamicReferenceString(leaf)
        ? resolvableReferenceSpans(leaf, new Set(secrets.values()))
        : [];
      if (isStrictlyInsideASpan(spans, at, at + needle.length)) continue;
      names ??= physicalNameSpans(physicalNameCopiesOf.get(secrets), leaf);
      const end = at + needle.length;
      if (names.some((n) => n.start <= at && end <= n.end)) continue;
      found.push({ start: at, end });
      if (first) return found;
    }
  }
  return found;
}

export function cutsContainmentNeedle(
  leaf: string,
  secrets: RecordedSecretValues,
  redacted: ReadonlyArray<{ start: number; end: number }>
): boolean {
  if (redacted.length === 0) return false;
  const needles = containmentNeedlesOf(secrets);
  if (needles.length === 0) return false;
  return needleOccurrencesOutsideReferences(leaf, needles, secrets, false).some((c) =>
    redacted.some(
      (m) => m.start < c.end && c.start < m.end && !(m.start <= c.start && c.end <= m.end)
    )
  );
}

/** Must run over the output of every other redaction pass. */
// Mask the whole leaf, not the span: an inline `***` is unrecognisable, so `drift --revert` and
// rollback would not refuse it.
export function flattenEmbeddedNoEchoLeaves<T>(value: T, secrets: RecordedSecretValues): T {
  const needles = containmentNeedlesOf(secrets);
  if (needles.length === 0) return value;
  const flattens = (leaf: string): boolean =>
    leaf !== SECRET_MASK && embedsNeedleOutsideReferences(leaf, needles, secrets);
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return flattens(node) ? SECRET_MASK : node;
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      let changed = false;
      const out = node.map((item: unknown) => {
        const next = walk(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : node;
    }
    if (isOrdinaryDate(node)) {
      const persisted = node.toJSON();
      return typeof persisted === 'string' && flattens(persisted) ? SECRET_MASK : node;
    }
    let out: Record<string, unknown> | undefined;
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      const next = walk(child);
      if (next === child) continue;
      // Null prototype so an own `__proto__` key lands as data.
      out ??= Object.assign(
        Object.create(null) as Record<string, unknown>,
        node as Record<string, unknown>
      );
      out[key] = next;
    }
    return out ?? node;
  };
  return walk(value) as T;
}

export function substringNeedlesOf(secrets: RecordedSecretValues): string[] {
  const needles: string[] = [];
  for (const plaintext of secrets.keys()) {
    if (!isMaskOnlyPlaintext(secrets, plaintext)) needles.push(plaintext);
  }
  return needles;
}

export function recordedExpressionsOf(secrets: RecordedSecretValues): Set<string> {
  const expressions = new Set<string>();
  for (const [plaintext, expression] of secrets) {
    if (!isMaskOnlyPlaintext(secrets, plaintext)) expressions.add(expression);
  }
  return expressions;
}

/**
 * In-run only, never persisted. A recovered value is still secret: every reader must re-register
 * it as a mask-only needle.
 */
const recoverableMaskedOutputs = new Map<string, unknown>();
/** Outputs of a producer with no resource change in this run: see `heldMaskedOutput`. */
const heldMaskedOutputs = new Map<string, unknown>();

function maskedOutputKey(
  identity: string,
  stackName: string,
  region: string,
  outputKey: string
): string {
  // `identity` stops cross-account hits. NUL-separated is not injective for the other parts, since
  // state-loaded names are unvalidated.
  return `${identity}\u0000${stackName}\u0000${region}\u0000${outputKey}`;
}

export function recordRecoverableMaskedOutput(
  identity: string,
  stackName: string,
  region: string,
  outputKey: string,
  plaintext: unknown,
  producerUnchanged = false
): void {
  const store = producerUnchanged ? heldMaskedOutputs : recoverableMaskedOutputs;
  store.set(maskedOutputKey(identity, stackName, region, outputKey), plaintext);
}

/**
 * `undefined` for a producer from an earlier run: callers must refuse, never write the mask to
 * AWS.
 */
export function recoverMaskedOutput(
  identity: string,
  stackName: string,
  region: string,
  outputKey: string
): unknown | undefined {
  return recoverableMaskedOutputs.get(maskedOutputKey(identity, stackName, region, outputKey));
}

/**
 * Serve only a read that would otherwise be refused, never a diff: a diff that sees the plaintext
 * re-sends every unchanged reader on every deploy.
 */
export function heldMaskedOutput(
  identity: string,
  stackName: string,
  region: string,
  outputKey: string
): unknown | undefined {
  return heldMaskedOutputs.get(maskedOutputKey(identity, stackName, region, outputKey));
}

export function clearRecoverableMaskedOutputs(): void {
  recoverableMaskedOutputs.clear();
  heldMaskedOutputs.clear();
  nestedOutputDigests.clear();
}

/** Per nested stack this run deployed: the digest of each output it stores as `***`. */
const nestedOutputDigests = new Map<
  string,
  { digests: Readonly<Record<string, string>>; sentNothing: boolean }
>();

export function recordNestedOutputDigests(
  identity: string,
  stackName: string,
  region: string,
  digests: Readonly<Record<string, string>>,
  sentNothing = false
): void {
  nestedOutputDigests.set(JSON.stringify([identity, stackName, region]), { digests, sentNothing });
}

/** Whether this run deployed the nested stack and changed none of its resources. */
export function nestedRunSentNothing(identity: string, stackName: string, region: string): boolean {
  return (
    nestedOutputDigests.get(JSON.stringify([identity, stackName, region]))?.sentNothing === true
  );
}

export function nestedOutputDigestsOfRun(
  identity: string,
  stackName: string,
  region: string
): Readonly<Record<string, string>> | undefined {
  return nestedOutputDigests.get(JSON.stringify([identity, stackName, region]))?.digests;
}
