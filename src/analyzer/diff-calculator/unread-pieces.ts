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
import { dynamicReferenceTokens } from '../../deployment/secret-redaction.js';
import { dispatchedIntrinsicKeyOf } from '../../deployment/secret-redaction/dispatched-intrinsic.js';
import { valueMentionsDynamicReference } from '../../deployment/secret-redaction/recorded-secrecy.js';
import { splitValueResolvesReferences } from '../../deployment/intrinsic-resolver/string-functions.js';
import { AWS_NO_VALUE } from '../../deployment/intrinsic-function-resolver.js';
import { builtParts, propertyParts, holdsSecretPart } from '../../deployment/moved-source-reads.js';
import { comparableSourcesOf } from '../../deployment/secret-redaction/masked-sources.js';
import { takenFnIfArms } from '../../deployment/recreate-target-readers.js';
import { readsAcrossStacks } from '../read-provenance-promotion.js';
import type { IntrinsicResolveFn } from './shared.js';

async function resolved(resolveFn: IntrinsicResolveFn, value: unknown): Promise<unknown> {
  return resolveFn(structuredClone(value)).catch(() => undefined);
}

/**
 * Whether a split cuts a value the deploy has already put a secret in. Reference text a parameter
 * default or a mapping holds is cut as text instead, in both passes.
 */
type CutsSecret = (operand: unknown, pieces: readonly unknown[]) => Promise<boolean>;

async function readsPiece(
  node: unknown,
  resolveFn: IntrinsicResolveFn,
  cutsSecret: CutsSecret
): Promise<boolean> {
  if (node === null || typeof node !== 'object') return false;
  const key = Array.isArray(node) ? undefined : dispatchedIntrinsicKeyOf(node);
  const args = key === undefined ? undefined : (node as Record<string, unknown>)[key];
  let children: readonly unknown[] = Object.values(node);
  if (key === 'Fn::If' && Array.isArray(args) && args.length === 3) {
    const taken = await resolved(resolveFn, { 'Fn::If': [args[0], 'yes', 'no'] });
    if (taken === 'yes' || taken === 'no') children = [taken === 'yes' ? args[1] : args[2]];
  }
  for (const child of children) {
    if (await readsPiece(child, resolveFn, cutsSecret)) return true;
  }
  if (key !== 'Fn::Split' || !Array.isArray(args)) return false;
  const [delimiter, operand] = args as [unknown, unknown];
  if (typeof delimiter !== 'string' || delimiter === '') return false;
  // A piece holding a whole reference is one the comparison did not cut.
  const pieces = await resolved(resolveFn, node);
  return (
    Array.isArray(pieces) && pieces.some(holdsWholeReference) && (await cutsSecret(operand, pieces))
  );
}

function isWholeReference(piece: unknown): boolean {
  return typeof piece === 'string' && dynamicReferenceTokens(piece)[0] === piece;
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

/** Whether an output is a piece of a secret its own template names, which the deploy stores masked. */
export async function readsSplitSecret(
  value: unknown,
  resolveFn: IntrinsicResolveFn
): Promise<boolean> {
  return (
    holdsSplit(value) &&
    readsPiece(value, resolveFn, async (operand) => splitValueResolvesReferences(operand))
  );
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
  // A delimiter out of the reference's own text cuts it only where the deploy cuts text too.
  const cutsSecret: CutsSecret = async (operand, pieces) => {
    // Public text holds the delimiter and stays beside each reference, so a record of such pieces
    // shows the split was deployed.
    if (pieces.length > 1 && !pieces.some(isWholeReference)) return false;
    if (splitValueResolvesReferences(operand)) return true;
    const probe = await resolved(resolveFn, { 'Fn::Split': ['resolve:', operand] });
    return Array.isArray(probe) && probe.some(holdsWholeReference);
  };
  let out: Record<string, unknown> | undefined;
  for (const [key, raw] of Object.entries(rawDesired)) {
    if (!holdsSplit(raw)) continue;
    if (!Object.hasOwn(args.resolved, key) || !Object.hasOwn(record.properties ?? {}, key))
      continue;
    if (!valueMentionsDynamicReference(record.properties[key])) continue;
    if (!valueMentionsDynamicReference(args.resolved[key])) continue;
    if (await isRecordedTemplate(record, key, raw, args.fingerprinter)) continue;
    const kept = await withUnreadPieces(
      raw,
      (node) => readsPiece(node, resolveFn, cutsSecret),
      resolveFn
    );
    if (kept !== undefined) (out ??= { ...args.resolved })[key] = kept.value;
  }
  return out ?? args.resolved;
}

/**
 * Public text cut from an attribute that repeats a secret, which a comparison does not cut. The
 * producer's record shows that text, so no secret is read to see that it did not move.
 */
export function withPublicPieces(
  record: ResourceState,
  desired: Record<string, unknown>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  records: Readonly<Record<string, ResourceState>>
): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(desired)) {
    const recorded: unknown = Object.hasOwn(record.properties ?? {}, key)
      ? record.properties[key]
      : undefined;
    if (typeof recorded !== 'string' || !holdsSplit(value)) continue;
    const parts = builtParts(takenFnIfArms(value, conditions ?? {}), { records });
    if (parts === undefined || holdsSecretPart(parts) || parts.join('') !== recorded) continue;
    (out ??= { ...desired })[key] = recorded;
  }
  return out ?? desired;
}

/**
 * Whether the record says what the property was built from, and that can be compared with what it
 * reads now. `promoteReadProvenance` then plans a move: a mask that proves nothing is no doubt.
 */
export function comparesByParts(
  record: ResourceState,
  key: string,
  template: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  records: Readonly<Record<string, ResourceState>>
): boolean {
  const compared = comparableSourcesOf(record).some(
    ({ path }) => path[0] === 'properties' && path[1] === key
  );
  if (!compared && propertyParts(record, key).length === 0) return false;
  if (maskedPropertyFingerprintsOf(record).get(key) !== maskedPropertyFingerprint(template)) {
    return false;
  }
  const taken = takenFnIfArms(template, conditions ?? {});
  return readsAcrossStacks(taken) || builtParts(taken, { records }) !== undefined;
}

async function isRecordedTemplate(
  record: ResourceState,
  key: string,
  raw: unknown,
  fingerprinter: InputFingerprinter | undefined
): Promise<boolean> {
  const text = maskedPropertyFingerprintsOf(record).get(key);
  // An entry that is no fingerprint was refused, on every deploy: nothing will ever prove it.
  if (text === undefined) return Object.hasOwn(record.maskedPropertyFingerprints ?? {}, key);
  if (text !== maskedPropertyFingerprint(raw)) return false;
  const bound = maskedPropertyInputFingerprintsOf(record).get(key);
  const now = bound === undefined ? undefined : await fingerprinter?.(key).catch(() => undefined);
  if (bound === undefined || now === undefined) return true;
  return splitInputFingerprint(now).input === splitInputFingerprint(bound).input;
}
