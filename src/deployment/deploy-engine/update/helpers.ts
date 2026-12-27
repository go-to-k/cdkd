import { isMaskLeaf, mentionsDynamicReference } from '../../secret-redaction/recorded-secrecy.js';
import { type DeployEngine } from '../../deploy-engine.js';
import { plaintextSent } from '../../secret-redaction/masked-sources/records.js';
import { tokensIn } from './legacy-spelling.js';
import { extractAllDependencies } from '../record-shape.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { type ResourceState } from '../../../types/state.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import {
  maskAtCoordinates,
  isSingleDynamicReferenceToken,
  recordLogOnlyValue,
  maskSecretsInText,
  type RecordedSecretValues,
} from '../../secret-redaction.js';

export function setAtCoordinate(
  bag: Record<string, unknown>,
  coordinate: readonly (string | number)[],
  value: unknown
): Record<string, unknown> {
  const write = (node: unknown, depth: number): unknown => {
    if (depth === coordinate.length) return value;
    const segment = coordinate[depth]!;
    if (Array.isArray(node) && typeof segment === 'number') {
      const copy = [...node];
      copy[segment] = write(node[segment], depth + 1);
      return copy;
    }
    if (node !== null && typeof node === 'object' && typeof segment === 'string') {
      const record = node as Record<string, unknown>;
      return { ...record, [segment]: write(record[segment], depth + 1) };
    }
    return node;
  };
  return write(bag, 0) as Record<string, unknown>;
}

/** Booleans are left out: `true` would mask every line saying it. */
export function scalarLeavesOf(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string') into.add(value);
  else if (typeof value === 'number') into.add(String(value));
  else if (Array.isArray(value)) for (const item of value) scalarLeavesOf(item, into);
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) scalarLeavesOf(item, into);
  }
  return into;
}

export function recordPreviousNoEchoLeaves(
  registry: RecordedSecretValues,
  stored: unknown,
  desiredLeaves: ReadonlySet<string>,
  resolution: RecordedSecretValues,
  shapeMoved: boolean
): void {
  for (const leaf of scalarLeavesOf(stored)) {
    if (isMaskLeaf(leaf) || desiredLeaves.has(leaf)) continue;
    if (shapeMoved && (leaf === 'true' || leaf === 'false')) continue;
    recordLogOnlyValue(registry, leaf);
    // An earlier mask from the resolution bag can cut a secret embedded in the leaf, so record
    // that spelling too.
    const partlyMasked = maskSecretsInText(leaf, resolution);
    if (partlyMasked !== leaf && !isMaskLeaf(partlyMasked)) {
      recordLogOnlyValue(registry, partlyMasked);
    }
  }
}

export function recordHoldsEmbeddedReference(record: {
  properties?: unknown;
  attributes?: unknown;
}): boolean {
  const walk = (node: unknown): boolean => {
    if (typeof node === 'string') {
      return mentionsDynamicReference(node) && !isSingleDynamicReferenceToken(node);
    }
    if (node === null || typeof node !== 'object') return false;
    return Object.values(node as Record<string, unknown>).some(walk);
  };
  return walk(record.properties) || walk(record.attributes);
}

export function redactionRewrittenPaths(
  resolvedProps: Record<string, unknown>,
  desiredForSkipCheck: Record<string, unknown>,
  comparisonCoordinates: Parameters<typeof maskAtCoordinates>[1]
): Set<string> {
  const masked = maskAtCoordinates({ ...resolvedProps }, comparisonCoordinates);
  return new Set(
    Object.keys(masked).filter(
      (key) => keyOrderFreeJson(masked[key]) !== keyOrderFreeJson(desiredForSkipCheck[key])
    )
  );
}

export function readsProducerReplacedThisRun(
  engine: DeployEngine,
  template: CloudFormationTemplate | undefined,
  logicalId: string,
  stateResources: Record<string, ResourceState>,
  property?: string
): boolean {
  const producers =
    property === undefined
      ? extractAllDependencies(template, logicalId)
      : engine.templateParser.extractReferences(
          template?.Resources?.[logicalId]?.Properties?.[property]
        );
  return [...(producers ?? [])].some((id) => {
    const loaded = Object.hasOwn(engine.healBaseline, id) ? engine.healBaseline[id] : undefined;
    if (loaded === undefined) return false;
    const now = Object.hasOwn(stateResources, id) ? stateResources[id] : undefined;
    return now !== undefined && now.physicalId !== loaded.physicalId;
  });
}

/**
 * `masked`, with the recorded spelling of each hidden leaf that an older record holds in the clear,
 * or as references that stood for the same text when `record` was sent: it is unmoved.
 */
export function withRecordedTexts<T>(
  masked: T,
  value: unknown,
  recorded: unknown,
  record: ResourceState
): T {
  if (isMaskLeaf(masked)) {
    const unmoved = typeof recorded === 'string' && textSent(record, recorded) === value;
    return (unmoved ? recorded : masked) as T;
  }
  if ([masked, value, recorded].some((node) => typeof node !== 'object' || node === null)) {
    return masked;
  }
  const at = (bag: unknown, key: string): unknown =>
    Object.hasOwn(bag as object, key) ? (bag as Record<string, unknown>)[key] : undefined;
  const entries = Object.entries(masked as object).map(([key, leaf]) => [
    key,
    withRecordedTexts(leaf, at(value, key), at(recorded, key), record),
  ]);
  return (Array.isArray(masked)
    ? entries.map(([, leaf]) => leaf)
    : Object.fromEntries(entries)) as unknown as T;
}

/** What `recorded` stood for when `record` was sent, where this run knows it. */
function textSent(record: ResourceState, recorded: string): string | undefined {
  let text = recorded;
  for (const token of new Set(tokensIn(recorded))) {
    const plaintext = plaintextSent(record, token);
    if (plaintext === undefined) return undefined;
    text = text.replaceAll(token, () => plaintext);
  }
  return text;
}

/** Whether `recorded` shows a text of `value` that `masked` hides. */
export function holdsHiddenText(masked: unknown, value: unknown, recorded: unknown): boolean {
  if (typeof recorded === 'string') {
    return recorded === value && typeof masked === 'string' && masked !== value;
  }
  if ([masked, value, recorded].some((node) => typeof node !== 'object' || node === null)) {
    return false;
  }
  const [stored, given] = [masked, value] as [Record<string, unknown>, Record<string, unknown>];
  return Object.entries(recorded as object).some(
    ([key, text]) =>
      Object.hasOwn(stored, key) &&
      Object.hasOwn(given, key) &&
      holdsHiddenText(stored[key], given[key], text)
  );
}
