/**
 * An earlier cdkd sent the text of a reference that a parameter or a mapping holds, and its record
 * may hold the text in any shape. Whether such a property changed is therefore asked of that
 * version's own comparison, never read from the text.
 */
import { isDeepStrictEqual } from 'node:util';
import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import {
  isReadableBag,
  type PropertyChange,
  type ResourceChange,
  type ResourceState,
} from '../types/state.js';
import {
  inputFingerprinter,
  maskedInputFingerprintsFor,
  maskedPropertyInputFingerprintsOf,
  maskedPropertyFingerprint,
  maskedReferenceFingerprintsFor,
  maskedSpelledFingerprintsFor,
  withSpelledBackfill,
} from './masked-property-fingerprints.js';
import type { MaskedInputSources } from './masked-property-fingerprints/input-walk.js';
import type { PublicReferenceOf } from './masked-property-fingerprints/public-references.js';
import { sameInput } from './earlier-masked-inputs.js';
import { injectiveKey } from '../state/record-keys.js';
import { recordedProvenanceOf, referenceTokensIn } from './reference-provenance-record.js';
import {
  maskAtCoordinates,
  noEchoCoordinatesOf,
  type NoEchoPositionSources,
  SECRET_MASK,
} from './secret-redaction.js';
import { holdsMaskLeaf, mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { inputsRead, warnOfSentText } from './unsent-reference-heal.js';
import { sameAroundPadding } from './padded-comparison.js';

type Changes = ReadonlyMap<string, ResourceChange>;

/** `now` and `sent` can hold a secret's value: never log or write them. */
export interface SavedValue {
  value: unknown;
  now: unknown;
  sent: unknown;
}

export interface EarlierComparisonInput {
  /** Mutated: a property that is left as it is takes what this version would record for it. */
  resources: Record<string, ResourceState>;
  template: CloudFormationTemplate;
  conditions: Record<string, boolean> | undefined;
  /** Runs the comparison of an earlier cdkd over the records as they were loaded. */
  earlier: () => Promise<Changes>;
  calculator: DiffCalculator;
  /** Runs the comparison of this version over `resources`. */
  now: (calculator: DiffCalculator) => Promise<Map<string, ResourceChange>>;
  resolve: (value: unknown) => Promise<unknown>;
  /** What an earlier cdkd gave for a node of the template. */
  asSent: (value: unknown) => Promise<unknown>;
  /** What a save of `node` writes, and whether AWS then holds something else than was sent. */
  saved?: (key: string, node: unknown) => Promise<SavedValue>;
  sources: MaskedInputSources | undefined;
  noEcho: NoEchoPositionSources | undefined;
  publicReferences: () => PublicReferenceOf | undefined;
  region: string;
  /** The properties reported so far. */
  said: Set<string>;
  warn: (line: string) => void;
}

/**
 * Today's changes, without a replacement by a create-only property that an earlier cdkd would have
 * found unchanged.
 */
export async function changesSinceEarlier(
  input: EarlierComparisonInput
): Promise<Map<string, ResourceChange>> {
  const warnings: string[] = [];
  let earlier: Changes | undefined;
  let changes = await input.now(collecting(input.calculator, warnings));
  const before = { ...input.resources };
  if (heldIn(changes, undefined, before).length > 0) earlier = await input.earlier();
  const held = earlier === undefined ? [] : heldIn(changes, earlier, before);
  if (held.length === 0) {
    for (const line of warnings) input.warn(line);
    return changes;
  }
  for (const { logicalId, rows } of held) {
    for (const row of rows) await settle(input, logicalId, row.path);
  }
  changes = await input.now(input.calculator);
  for (const { logicalId, rows } of heldIn(changes, earlier, before)) {
    const change = changes.get(logicalId)!;
    const promoted = (earlier!.get(logicalId)!.propertyChanges ?? []).filter((row) =>
      rows.some((other) => other.path === row.path)
    );
    const left = [...change.propertyChanges!.filter((row) => !rows.includes(row)), ...promoted];
    const unchanged = left.length === 0 && (change.attributeChanges?.length ?? 0) === 0;
    changes.set(logicalId, {
      ...change,
      propertyChanges: left,
      ...(unchanged && { changeType: 'NO_CHANGE' as const }),
    });
  }
  return changes;
}

/** `calculator`, with its warnings put into `lines`: the comparison may run again. */
export function collecting(calculator: DiffCalculator, lines: string[]): DiffCalculator {
  return withLogger(calculator, { warn: (line: string) => void lines.push(line) });
}

/** For a question of its own: the lines of a comparison print the values it is given. */
export function comparingQuietly(calculator: DiffCalculator): DiffCalculator['compareProperties'] {
  const none = (): void => undefined;
  const quiet = withLogger(calculator, { debug: none, info: none, warn: none });
  return (...args) => quiet.compareProperties(...args);
}

function withLogger(calculator: DiffCalculator, own: object): DiffCalculator {
  // Configurable: a masking calculator wraps this one in a proxy, which may give another logger.
  const over = (values: object): PropertyDescriptorMap =>
    Object.fromEntries(
      Object.entries(values).map(([key, value]: [string, unknown]) => [
        key,
        { value, configurable: true, writable: true },
      ])
    );
  const logger: unknown = Object.create(calculator.logger ?? null, over(own));
  return Object.create(calculator, over({ logger })) as DiffCalculator;
}

/** Whether this version has written the record of a masked property: it compares its own. */
export const comparedBefore = (record: ResourceState | undefined, key: string): boolean =>
  record?.maskedPropertySpelledFingerprints?.[key] !== undefined;

/** The replacing rows an earlier cdkd would not have found, of resources it would not replace. */
function heldIn(
  changes: Changes,
  earlier: Changes | undefined,
  records: Readonly<Record<string, ResourceState>>
): Array<{ logicalId: string; rows: PropertyChange[] }> {
  const found: Array<{ logicalId: string; rows: PropertyChange[] }> = [];
  for (const [logicalId, { changeType, propertyChanges = [] }] of changes) {
    if (changeType !== 'UPDATE') continue;
    const before = earlier?.get(logicalId);
    if (earlier !== undefined && (before === undefined || before.changeType === 'CREATE')) continue;
    const listed = before?.propertyChanges ?? [];
    if (listed.some((row) => row.requiresReplacement && row.noEchoPromoted !== true)) continue;
    const rows = propertyChanges.filter(
      (row) =>
        row.requiresReplacement &&
        row.noEchoPromoted !== true &&
        !comparedBefore(records[logicalId], row.path) &&
        // A promoted row only says that the update compares the hidden value with AWS.
        !listed.some((other) => other.path === row.path && other.noEchoPromoted !== true)
    );
    if (rows.length > 0) found.push({ logicalId, rows });
  }
  return found;
}

/**
 * Leaves a property as it is, and says so where AWS holds a text of a reference there. With
 * `asBound`, only the padding of a parameter's text differs: AWS holds no reference text.
 */
export async function settle(
  input: Omit<EarlierComparisonInput, 'earlier' | 'now' | 'calculator' | 'asSent'> &
    Partial<Pick<EarlierComparisonInput, 'asSent'>>,
  logicalId: string,
  key: string,
  written?: unknown,
  asBound?: true
): Promise<void> {
  const record = input.resources[logicalId];
  const node = input.template.Resources?.[logicalId]?.Properties?.[key];
  if (record === undefined || node === undefined || !isReadableBag(record.properties)) return;
  const properties = record.properties as Record<string, unknown>;
  let desired: unknown;
  try {
    desired = await input.resolve(structuredClone(node));
  } catch {
    return;
  }
  const stored = properties[key];
  const shown = input.noEcho
    ? maskAtCoordinates(
        { [key]: desired },
        noEchoCoordinatesOf({ [key]: node }, { [key]: desired }, input.noEcho)
      )[key]
    : desired;
  const saved = await input.saved?.(key, node).catch(() => undefined);
  // `shown` can hold a short secret that no needle finds: only a save tells what to record.
  if (input.saved !== undefined && saved === undefined && written === undefined) return;
  const value = written ?? (saved === undefined ? asRecorded(stored, shown) : saved.value);
  const observed = isReadableBag(record.observedProperties)
    ? (record.observedProperties as Record<string, unknown> | undefined)
    : undefined;
  const seen = observed !== undefined && Object.hasOwn(observed, key) ? observed[key] : undefined;
  let next: ResourceState = { ...record, properties: { ...properties, [key]: value } };
  const now = saved === undefined ? desired : saved.now;
  const sent =
    asBound === true || input.asSent === undefined
      ? now
      : saved === undefined
        ? await input.asSent(structuredClone(node)).catch(() => now)
        : saved.sent;
  // A text an earlier cdkd sent that differs from today's only by a parameter's padding is no
  // reference text.
  if (asBound !== true && holdsSentText(sent, now, value, seen) && !sameAroundPadding(sent, now)) {
    if (!input.said.has(injectiveKey(logicalId, key))) {
      input.said.add(injectiveKey(logicalId, key));
      await warnOfSentText({ ...input, logicalId, key, node, record });
    }
    // What AWS does not hold, so that `cdkd drift` still reports the text there.
    if (seen !== undefined) {
      next = { ...next, observedProperties: { ...observed, [key]: withoutMasks(value, seen) } };
    }
  }
  const tokens = referenceTokensIn(value);
  if (tokens.size > 0) {
    next.referenceProvenance = {
      ...record.referenceProvenance,
      ...Object.fromEntries(
        [...tokens].map((token) => [
          token,
          {
            region: input.region,
            // A rotation is found by the versions that were sent.
            ...recordedProvenanceOf(record, token),
            throughParameter: true,
          },
        ])
      ),
    };
  }
  if (holdsMaskLeaf(value)) next = await withFingerprints(input, next, logicalId, key, node);
  input.resources[logicalId] = next;
}

/** Reports the create-only properties of a masked record that AWS holds a text of a reference in. */
export async function warnOfHiddenText(
  input: Parameters<typeof settle>[0] & Pick<EarlierComparisonInput, 'calculator'>,
  logicalId: string,
  loaded: ResourceState | undefined,
  /** Whether the update judges the property itself, by the MACs of a NoEcho parameter. */
  judged: (node: unknown) => boolean
): Promise<void> {
  const record = input.resources[logicalId];
  if (record === undefined || !isReadableBag(loaded?.properties)) return;
  const nodes = input.template.Resources?.[logicalId]?.Properties ?? {};
  for (const [key, stored] of Object.entries(loaded!.properties as Record<string, unknown>)) {
    // A record this version wrote was reported by the deploy that wrote it.
    if (comparedBefore(loaded, key)) continue;
    if (
      !holdsMaskLeaf(stored) ||
      input.said.has(injectiveKey(logicalId, key)) ||
      !Object.hasOwn(nodes, key)
    )
      continue;
    const node = nodes[key];
    if (judged(node) || (await holdsOwnInputs(input, nodes, loaded!, key))) continue;
    if (!(await holdsHeldText(input, node))) continue;
    const other = { ...record.properties, [key]: 'changed' };
    const rows = await comparingQuietly(input.calculator)(
      record.resourceType,
      record.properties,
      other
    );
    if (!rows.some((row) => row.requiresReplacement)) continue;
    const saved = await input.saved?.(key, node).catch(() => undefined);
    if (saved === undefined) continue;
    const seen = (record.observedProperties as Record<string, unknown> | undefined)?.[key];
    if (
      holdsSentText(saved.sent, saved.now, saved.value, seen) &&
      !sameAroundPadding(saved.sent, saved.now)
    ) {
      input.said.add(injectiveKey(logicalId, key));
      await warnOfSentText({ ...input, logicalId, key, node, record });
    }
  }
}

/** Whether the record holds the inputs as this version tells them, which an earlier one did not. */
async function holdsOwnInputs(
  { sources }: Parameters<typeof settle>[0],
  nodes: Record<string, unknown>,
  loaded: ResourceState,
  key: string
): Promise<boolean> {
  const recorded = maskedPropertyInputFingerprintsOf(loaded).get(key);
  if (sources === undefined || recorded === undefined) return false;
  const as = (from: MaskedInputSources): Promise<string | undefined> =>
    inputFingerprinter(nodes, from)(key).catch(() => undefined);
  const now = await as(sources);
  if (now === undefined || !sameInput(now, recorded)) return false;
  const before = await as({ ...sources, asEarlier: true });
  return before !== undefined && !sameInput(before, recorded);
}

/** Spares every other property the read of its secrets. */
async function holdsHeldText(
  { template, conditions, asSent }: Parameters<typeof settle>[0],
  node: unknown
): Promise<boolean> {
  if (asSent === undefined) return false;
  for (const read of inputsRead(node, template, conditions)) {
    const sent = await asSent(structuredClone(read)).catch(() => undefined);
    const text = JSON.stringify(sent) ?? '';
    if (text.includes('{{resolve:') || mentionsMask(text)) return true;
  }
  return false;
}

/**
 * AWS's own answer decides where it is readable: a record imported from CloudFormation holds text
 * AWS never held.
 */
function holdsSentText(sent: unknown, now: unknown, value: unknown, seen: unknown): boolean {
  // Its record spells a secret value and the text of its reference alike.
  const plain = (text: unknown) =>
    typeof text !== 'string' || !(mentionsMask(text) || text.includes('{{resolve:'));
  if (typeof seen === 'string' && plain(seen) && plain(value)) {
    return !isDeepStrictEqual(seen, value);
  }
  if (seen === undefined || typeof seen === 'string') return !isDeepStrictEqual(sent, now);
  if (seen === null || typeof seen !== 'object') return false;
  const at = (bag: unknown, key: string): unknown =>
    bag !== null && typeof bag === 'object' && Object.hasOwn(bag, key)
      ? (bag as Record<string, unknown>)[key]
      : undefined;
  return Object.entries(seen).some(([key, child]) =>
    child === undefined ? false : holdsSentText(at(sent, key), at(now, key), at(value, key), child)
  );
}

/** `desired` as a save writes it: a text that holds a hidden part is masked whole. */
function asRecorded(stored: unknown, desired: unknown): unknown {
  if (typeof stored === 'string' && typeof desired === 'string') {
    return mentionsMask(stored) || mentionsMask(desired) ? SECRET_MASK : desired;
  }
  if (Array.isArray(desired)) {
    return desired.map((item, i) =>
      asRecorded(Array.isArray(stored) ? stored[i] : undefined, item)
    );
  }
  if (desired !== null && typeof desired === 'object') {
    const bag = (stored !== null && typeof stored === 'object' ? stored : {}) as object;
    return Object.fromEntries(
      Object.entries(desired).map(([key, child]) => [
        key,
        asRecorded(
          Object.hasOwn(bag, key) ? (bag as Record<string, unknown>)[key] : undefined,
          child
        ),
      ])
    );
  }
  return desired;
}

/** `value`, with the reference opener where it is hidden: a drift check reports that leaf. */
function withoutMasks(value: unknown, seen: unknown): unknown {
  if (typeof value === 'string') {
    return mentionsMask(value) && !(typeof seen === 'string' && mentionsMask(seen))
      ? '{{resolve:'
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item, i) => withoutMasks(item, Array.isArray(seen) ? seen[i] : undefined));
  }
  if (value === null || typeof value !== 'object') return value;
  const bag = (seen !== null && typeof seen === 'object' ? seen : {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      withoutMasks(child, Object.hasOwn(bag, key) ? bag[key] : undefined),
    ])
  );
}

async function withFingerprints(
  { sources, publicReferences, template }: Parameters<typeof settle>[0],
  record: ResourceState,
  logicalId: string,
  key: string,
  node: unknown
): Promise<ResourceState> {
  const next: ResourceState = {
    ...record,
    maskedPropertyFingerprints: {
      ...record.maskedPropertyFingerprints,
      [key]: maskedPropertyFingerprint(node),
    },
  };
  if (sources === undefined) return next;
  const props = template.Resources![logicalId]!.Properties!;
  const fingerprinter = inputFingerprinter(props, sources);
  next.maskedPropertyInputFingerprints = {
    ...record.maskedPropertyInputFingerprints,
    ...(await maskedInputFingerprintsFor([key], fingerprinter)),
  };
  const referenceOf = publicReferences();
  if (referenceOf !== undefined) {
    next.maskedPropertyReferenceFingerprints = {
      ...record.maskedPropertyReferenceFingerprints,
      ...(await maskedReferenceFingerprintsFor([key], props, referenceOf, fingerprinter)),
    };
  }
  return withSpelledBackfill(next, await maskedSpelledFingerprintsFor([key], fingerprinter));
}
