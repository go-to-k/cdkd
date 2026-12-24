import { holdsMaskLeaf } from '../secret-redaction/recorded-secrecy.js';
import { noEchoParameterNodesAt, noEchoParametersReadBy } from '../secret-redaction.js';
import type { NoEchoCoordinate, NoEchoPositionSources } from '../secret-redaction.js';
import { maskedPropertyFingerprint, splitInputFingerprint } from './core.js';
import { isPlainObject, type MaskedInputSources } from './input-walk.js';
import { maskedInputWalk } from './nested-outputs.js';
import {
  type InputFingerprinter,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  passedSecretVerdictOf,
} from './records.js';

export async function staleNoEchoNonProofs(args: {
  record: { properties?: unknown };
  templateProps: Record<string, unknown>;
  resolvedProps: unknown;
  staleCoordinates: readonly NoEchoCoordinate[];
  moved: Iterable<string>;
  fingerprinter: InputFingerprinter | undefined;
  sources: MaskedInputSources | undefined;
}): Promise<{ unmoved: Set<string>; proven: Set<string>; unprovable: Set<string> }> {
  const { record, templateProps, staleCoordinates, fingerprinter, sources } = args;
  const unmoved = new Set<string>();
  const proven = new Set<string>();
  const unprovable = new Set<string>();
  const moved = new Set(args.moved);
  const recordedText = maskedPropertyFingerprintsOf(record);
  const recordedProps = (isPlainObject(record.properties) ? record.properties : {}) as Record<
    string,
    unknown
  >;
  for (const key of new Set(staleCoordinates.map((coordinate) => coordinate[0]))) {
    if (typeof key !== 'string' || !moved.has(key) || !Object.hasOwn(templateProps, key)) continue;
    if (maskedPropertyFingerprint(templateProps[key]) !== recordedText.get(key)) continue;
    if ((await passedSecretVerdictOf(fingerprinter, key, record)) === 'changed') continue;
    if (everyMaskedLeafIsStale(recordedProps[key], [key], staleCoordinates)) {
      unmoved.add(key);
    } else if (sources !== undefined) {
      const verdict = await staleLeafInputsVerdict({
        record,
        key,
        templateProps,
        resolvedProps: args.resolvedProps,
        staleCoordinates,
        sources,
      });
      if (verdict === 'moved') continue;
      unmoved.add(key);
      (verdict === 'proven' ? proven : unprovable).add(key);
    }
  }
  return { unmoved, proven, unprovable };
}

function everyMaskedLeafIsStale(
  node: unknown,
  path: readonly (string | number)[],
  stale: readonly NoEchoCoordinate[]
): boolean {
  if (stale.some((coordinate) => JSON.stringify(coordinate) === JSON.stringify(path))) return true;
  if (Array.isArray(node))
    return node.every((item, index) => everyMaskedLeafIsStale(item, [...path, index], stale));
  if (node !== null && typeof node === 'object')
    return Object.entries(node).every(([child, value]) =>
      everyMaskedLeafIsStale(value, [...path, child], stale)
    );
  return !holdsMaskLeaf(node);
}

export const MAX_STALE_REHASHES = 2 ** 10;

export type StaleLeafInputsVerdict = 'proven' | 'moved' | 'unprovable';

export async function staleLeafInputsVerdict(args: {
  record: unknown;
  key: string;
  templateProps: Record<string, unknown>;
  resolvedProps: unknown;
  staleCoordinates: readonly NoEchoCoordinate[];
  sources: MaskedInputSources;
}): Promise<StaleLeafInputsVerdict> {
  const { record, key, templateProps, resolvedProps, sources } = args;
  const bound = maskedPropertyInputFingerprintsOf(record).get(key);
  if (bound === undefined || !Object.hasOwn(templateProps, key)) return 'moved';
  const stale = args.staleCoordinates.filter((coordinate) => coordinate[0] === key);
  if (stale.length === 0) return 'moved';
  const declared = new Set(
    isPlainObject(sources.template.Parameters) ? Object.keys(sources.template.Parameters) : []
  );
  const readSources = (parameters: ReadonlySet<string>): NoEchoPositionSources => ({
    parameters,
    ...(sources.conditions !== undefined && { conditions: sources.conditions }),
  });
  const nodes = [
    ...noEchoParameterNodesAt(templateProps, resolvedProps, declared, sources.conditions).values(),
  ];
  const staleNodes = new Set<unknown>();
  const read = new Set<string>();
  for (const coordinate of stale) {
    const at = nodes.find(
      (entry) => JSON.stringify(entry.coordinate) === JSON.stringify(coordinate)
    );
    if (at === undefined) return 'moved';
    const names = noEchoParametersReadBy(at.node, readSources(declared));
    if (names.length === 0) return 'moved';
    staleNodes.add(at.node);
    for (const name of names) read.add(name);
  }
  // Never cover, on the hash's word, a parameter the key also reads outside its stale leaves: a
  // match there leaves its value unseen.
  const outside = new Set(
    noEchoParametersReadBy(withoutNodes(templateProps[key], staleNodes), readSources(read))
  );
  const resolved = new Map<unknown, ReturnType<MaskedInputSources['resolve']>>();
  const resolve: MaskedInputSources['resolve'] = (node) => {
    if (!resolved.has(node)) resolved.set(node, sources.resolve(node));
    return resolved.get(node)!;
  };
  const loadChild = sources.childTemplate;
  const children = new Map<string, ReturnType<NonNullable<typeof loadChild>>>();
  const childTemplate =
    loadChild &&
    ((logicalId: string) => {
      if (!children.has(logicalId)) children.set(logicalId, loadChild(logicalId));
      return children.get(logicalId);
    });
  const recorded = splitInputFingerprint(bound).input;
  const matches = async (covered: ReadonlySet<string>): Promise<boolean | undefined> => {
    const asWritten: MaskedInputSources = {
      ...sources,
      resolve,
      ...(childTemplate !== undefined && { childTemplate }),
      parameterInput: (name) =>
        covered.has(name) ? { kind: 'secret' } : sources.parameterInput(name),
    };
    const now = await maskedInputWalk(templateProps[key], asWritten).catch(() => undefined);
    if (now === undefined) return undefined;
    return [now.fingerprint, now.legacy].some(
      (form) => form !== undefined && splitInputFingerprint(form).input === recorded
    );
  };
  // Each phase's whole set is tried first, outside the budget; all other re-hashes share one
  // budget, and past it the key reads moved.
  const candidates = [...read].filter((name) => !outside.has(name));
  const whole = await matches(new Set(candidates));
  if (whole === undefined) return 'moved';
  if (whole) return 'proven';
  if (outside.size > 0) {
    const wholeRead = await matches(read);
    if (wholeRead === undefined) return 'moved';
    if (wholeRead) return 'unprovable';
  }
  let budget = MAX_STALE_REHASHES;
  for (const subset of subsetsLargestFirst(candidates)) {
    if (subset.length === candidates.length) continue;
    if (budget-- <= 0) return 'moved';
    const matched = await matches(new Set(subset));
    if (matched === undefined) return 'moved';
    if (matched) return 'proven';
  }
  if (outside.size > 0) {
    for (const subset of subsetsLargestFirst([...read])) {
      if (subset.length === read.size) continue;
      if (budget-- <= 0) return 'moved';
      if (!subset.some((name) => outside.has(name))) continue;
      const matched = await matches(new Set(subset));
      if (matched === undefined) return 'moved';
      if (matched) return 'unprovable';
    }
  }
  return 'moved';
}

function* subsetsLargestFirst(names: readonly string[]): Generator<string[]> {
  const n = names.length;
  for (let size = n; size >= 0; size--) {
    const at = Array.from({ length: size }, (_, i) => i);
    for (;;) {
      yield at.map((i) => names[i]!);
      let i = size - 1;
      while (i >= 0 && at[i] === n - size + i) i--;
      if (i < 0) break;
      at[i]!++;
      for (let j = i + 1; j < size; j++) at[j] = at[j - 1]! + 1;
    }
  }
}

function withoutNodes(value: unknown, nodes: ReadonlySet<unknown>): unknown {
  if (nodes.has(value)) return null;
  if (Array.isArray(value)) return value.map((item) => withoutNodes(item, nodes));
  if (isPlainObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([child, item]) => [child, withoutNodes(item, nodes)])
    );
  return value;
}
