import type { ResourceState } from '../../types/state.js';
import {
  maskedPropertyFingerprint,
  splitInputFingerprint,
} from '../../deployment/masked-property-fingerprints/core.js';
import {
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  type InputFingerprinter,
} from '../../deployment/masked-property-fingerprints/records.js';
import { holdsSplit } from '../../deployment/masked-property-fingerprints/split-reads.js';
import { splitOutsideDynamicReferences } from '../../deployment/secret-redaction/nested-stack.js';
import { dynamicReferenceTokens } from '../../deployment/secret-redaction.js';
import { dispatchedIntrinsicKeyOf } from '../../deployment/secret-redaction/dispatched-intrinsic.js';
import {
  mentionsDynamicReference,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { AWS_NO_VALUE } from '../../deployment/intrinsic-function-resolver.js';
import type { IntrinsicResolveFn } from './shared.js';

/** `around`: the split also removes text outside the secret. `inside`: it can only cut the secret. */
type SecretSplit = 'none' | 'around' | 'inside';

async function resolved(resolveFn: IntrinsicResolveFn, value: unknown): Promise<unknown> {
  return resolveFn(structuredClone(value)).catch(() => undefined);
}

async function secretSplitOf(node: unknown, resolveFn: IntrinsicResolveFn): Promise<SecretSplit> {
  if (node === null || typeof node !== 'object') return 'none';
  if (Array.isArray(node)) return strongest(node, resolveFn);
  const key = dispatchedIntrinsicKeyOf(node);
  const args = key === undefined ? undefined : (node as Record<string, unknown>)[key];
  if (key === 'Fn::If' && Array.isArray(args) && args.length === 3) {
    const taken = await resolved(resolveFn, { 'Fn::If': [args[0], 'yes', 'no'] });
    if (taken === 'yes' || taken === 'no') {
      return secretSplitOf(taken === 'yes' ? args[1] : args[2], resolveFn);
    }
  }
  const inner = await strongest(Object.values(node), resolveFn);
  if (inner === 'inside' || key !== 'Fn::Split' || !Array.isArray(args)) return inner;
  const [delimiter, operand] = args as [unknown, unknown];
  if (typeof delimiter !== 'string' || delimiter === '') return inner;
  const text = await resolved(resolveFn, operand);
  if (typeof text !== 'string' || !mentionsDynamicReference(text)) return inner;
  // A piece holding a whole reference is one the comparison did not cut.
  const pieces = await resolved(resolveFn, node);
  if (!Array.isArray(pieces) || !pieces.some(holdsWholeReference)) return inner;
  return splitOutsideDynamicReferences(text, delimiter, () => true).length > 1
    ? 'around'
    : 'inside';
}

async function strongest(
  nodes: readonly unknown[],
  resolveFn: IntrinsicResolveFn
): Promise<SecretSplit> {
  let found: SecretSplit = 'none';
  for (const node of nodes) {
    const split = await secretSplitOf(node, resolveFn);
    if (split === 'inside') return split;
    if (split === 'around') found = split;
  }
  return found;
}

function holdsWholeReference(value: unknown): boolean {
  return dynamicReferenceTokens(JSON.stringify(value) ?? '').length > 0;
}

/** The template value with each intrinsic whose piece of a secret is unread left as written. */
async function withUnreadPieces(
  raw: unknown,
  isUnread: (node: object) => Promise<boolean>,
  resolveFn: IntrinsicResolveFn
): Promise<{ value: unknown } | undefined> {
  const kept: object[] = [];
  const slot = (index: number): string => `cdkd-unread-piece-${index}`;
  const prepare = async (node: unknown): Promise<unknown> => {
    if (node === null || typeof node !== 'object' || !holdsSplit(node)) return node;
    if (Array.isArray(node)) {
      const items: unknown[] = [];
      for (const item of node) items.push(await prepare(item));
      return items;
    }
    const key = dispatchedIntrinsicKeyOf(node);
    const args = key === undefined ? undefined : (node as Record<string, unknown>)[key];
    if (key === 'Fn::If' && Array.isArray(args) && args.length === 3) {
      return { 'Fn::If': [args[0], await prepare(args[1]), await prepare(args[2])] };
    }
    if (key !== undefined) {
      if (!(await isUnread(node))) return node;
      return slot(kept.push(node) - 1);
    }
    const entries: Array<[string, unknown]> = [];
    for (const [name, child] of Object.entries(node)) entries.push([name, await prepare(child)]);
    return Object.fromEntries(entries);
  };
  const prepared = await prepare(raw);
  if (kept.length === 0) return undefined;
  const value = await resolved(resolveFn, prepared);
  if (value === undefined || value === AWS_NO_VALUE) return undefined;
  const restore = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const at = kept.findIndex((_, index) => slot(index) === node);
      return at < 0 ? node : structuredClone(kept[at]);
    }
    if (Array.isArray(node)) return node.map(restore);
    if (node === null || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node).map(([name, child]) => [name, restore(child)]));
  };
  return { value: restore(value) };
}

/** Whether a value comes from a split of text holding a secret, which a comparison keeps whole. */
export async function readsSplitSecret(
  value: unknown,
  resolveFn: IntrinsicResolveFn
): Promise<boolean> {
  return holdsSplit(value) && (await secretSplitOf(value, resolveFn)) !== 'none';
}

/**
 * A comparison looks no secret up, so a piece of one resolves to the whole reference. Where the
 * record holds that reference and does not prove the template had the split already, the piece stays
 * as written, which compares as a change.
 */
export async function keepUnreadPieces(args: {
  record: ResourceState;
  rawDesired: Record<string, unknown>;
  resolved: Record<string, unknown>;
  resolveFn: IntrinsicResolveFn;
  fingerprinter: InputFingerprinter | undefined;
}): Promise<Record<string, unknown>> {
  const { record, rawDesired, resolveFn } = args;
  let out: Record<string, unknown> | undefined;
  for (const [key, raw] of Object.entries(rawDesired)) {
    if (!holdsSplit(raw)) continue;
    if (!Object.hasOwn(args.resolved, key) || !Object.hasOwn(record.properties ?? {}, key))
      continue;
    if (!valueMentionsDynamicReference(record.properties[key])) continue;
    if (!valueMentionsDynamicReference(args.resolved[key])) continue;
    const before = await recordedTemplate(record, key, raw, args.fingerprinter);
    if (before === 'same') continue;
    const kept = await withUnreadPieces(
      raw,
      async (node) => {
        const split = await secretSplitOf(node, resolveFn);
        return split === 'inside' || (split === 'around' && before === 'other');
      },
      resolveFn
    );
    if (kept !== undefined) (out ??= { ...args.resolved })[key] = kept.value;
  }
  return out ?? args.resolved;
}

async function recordedTemplate(
  record: ResourceState,
  key: string,
  raw: unknown,
  fingerprinter: InputFingerprinter | undefined
): Promise<'same' | 'other' | 'unknown'> {
  const text = maskedPropertyFingerprintsOf(record).get(key);
  if (text === undefined) {
    // An entry that is no fingerprint was refused, on every deploy: nothing will ever prove it.
    return Object.hasOwn(record.maskedPropertyFingerprints ?? {}, key) ? 'same' : 'unknown';
  }
  if (text !== maskedPropertyFingerprint(raw)) return 'other';
  const bound = maskedPropertyInputFingerprintsOf(record).get(key);
  const now = bound === undefined ? undefined : await fingerprinter?.(key).catch(() => undefined);
  if (bound === undefined || now === undefined) return 'same';
  return splitInputFingerprint(now).input === splitInputFingerprint(bound).input ? 'same' : 'other';
}
