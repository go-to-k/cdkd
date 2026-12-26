/**
 * Every needle here is LOG-ONLY: never persist, diff or send masked values; a physical id is the
 * record's identity.
 */
import type { ResourceState } from '../types/state.js';
import {
  ATOMIC_FINAL_SNAPSHOT_TYPES,
  finalSnapshotNameCut,
  PRE_DELETE_SNAPSHOT_TYPES,
} from '../provisioning/final-snapshot.js';
import { isSecretDerivedValue } from '../provisioning/masked-retry-logger.js';
import { secretPhysicalIdSegment } from '../provisioning/secret-physical-id.js';
import { secretDerivedNamePairs } from './rollback-executor/names.js';
import { currentLogLineMasker } from '../utils/log-line-masker.js';
import {
  type RecordedSecretValues,
  carryLogOnlyValues,
  containsRecordedSecret,
  createUnionSecretMasker,
  hasMaskableValues,
  maskSecretsInText,
  MIN_NEEDLE_LENGTH,
  printingCorpusOf,
  recordLogOnlyValue,
  SECRET_MASK,
  unionOfSecretBags,
  wholeStringLeavesOf,
} from './secret-redaction.js';

export function secretNameNeedlesOf(
  logicalId: string,
  record:
    | {
        resourceType?: unknown;
        physicalId?: unknown;
        properties?: unknown;
        attributes?: unknown;
        secretNamedAttributes?: unknown;
      }
    | undefined,
  secrets: RecordedSecretValues | undefined,
  /**
   * `embedded`: narrower bag for ids merely containing a value; key present but undefined reads
   * none, absent means `secrets`.
   */
  options?: { readonly embedded: RecordedSecretValues | undefined }
): Set<string> | undefined {
  const physicalId =
    typeof record?.physicalId === 'string' && record.physicalId !== ''
      ? record.physicalId
      : undefined;
  const bag = secrets !== undefined && hasMaskableValues(secrets) ? secrets : undefined;
  const mask = (text: string): string => (bag === undefined ? text : maskSecretsInText(text, bag));
  const unresolved = (value: string): boolean =>
    value.includes('{{resolve:') || value === SECRET_MASK;
  const embedded = options === undefined ? secrets : options.embedded;
  const embeddedBag = embedded !== undefined && hasMaskableValues(embedded) ? embedded : undefined;
  // A resolved name hides a secret under MIN_NEEDLE_LENGTH from `mask`: the record's own bag
  // answers whether it embeds one, at any length.
  const derivedFromSecret = (raw: unknown): raw is string =>
    isSecretDerivedValue(raw, mask) ||
    (typeof raw === 'string' &&
      embeddedBag !== undefined &&
      containsRecordedSecret([embeddedBag], raw));
  const named = {
    resourceType: record?.resourceType,
    properties: record?.properties,
    logicalId,
  };
  const needles = new Set<string>();
  const add = (needle: unknown): void => {
    if (typeof needle === 'string' && needle !== '') needles.add(needle);
  };
  for (const [raw, derived] of secretDerivedNamePairs({ ...named, physicalIds: [] })) {
    if (typeof raw === 'string' && !unresolved(raw) && derivedFromSecret(raw)) add(derived);
  }
  for (const [raw, spelling] of secretDerivedNamePairs({
    ...named,
    physicalIds: [physicalId ?? 'cdkd-no-physical-id-yet'],
  })) {
    if (!derivedFromSecret(raw)) continue;
    if (unresolved(raw)) {
      if (physicalId === undefined) continue;
      add(spelling);
    } else {
      add(raw);
      if (raw.toLowerCase() !== raw && raw.length >= MIN_NEEDLE_LENGTH) add(raw.toLowerCase());
    }
  }
  const properties = record?.properties;
  const path =
    properties !== null && typeof properties === 'object' && Object.hasOwn(properties, 'Path')
      ? (properties as Record<string, unknown>)['Path']
      : undefined;
  if (physicalId !== undefined && derivedFromSecret(path)) add(physicalId);
  add(secretPhysicalIdSegment(record?.resourceType, physicalId));
  if (embeddedBag !== undefined && physicalId !== undefined) {
    for (const needle of printingCorpusOf(embeddedBag).keys()) {
      if (
        needle !== '' &&
        (needle === physicalId ||
          (needle.length >= MIN_NEEDLE_LENGTH && physicalId.includes(needle)))
      ) {
        add(needle);
      }
    }
  }
  if (physicalId !== undefined) {
    for (const spelling of finalSnapshotSpellingsOf(physicalId, record?.resourceType, needles)) {
      add(spelling);
    }
  }
  for (const leaf of secretNamedAttributeLeavesOf(record)) add(leaf);
  return needles.size > 0 ? needles : undefined;
}

function secretNamedAttributeLeavesOf(
  record:
    | { resourceType?: unknown; attributes?: unknown; secretNamedAttributes?: unknown }
    | undefined
): string[] {
  if (record?.resourceType !== 'AWS::CloudFormation::Stack') return [];
  const names = record.secretNamedAttributes;
  const attributes = record.attributes;
  if (!Array.isArray(names) || attributes === null || typeof attributes !== 'object') return [];
  const leaves: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || !Object.hasOwn(attributes, name)) continue;
    for (const leaf of wholeStringLeavesOf((attributes as Record<string, unknown>)[name])) {
      if (leaf !== '' && leaf !== SECRET_MASK && !leaf.includes('{{resolve:')) leaves.push(leaf);
    }
  }
  return leaves;
}

export function secretNamedAttributeNamesOf(
  attributes: Readonly<Record<string, unknown>>,
  childResources: Readonly<Record<string, ResourceState>>,
  secrets: RecordedSecretValues | undefined
): string[] {
  const needles = [...printingCorpusOf(secretNamedRecordNeedles(childResources, secrets)).keys()];
  if (needles.length === 0) return [];
  const names: string[] = [];
  for (const [name, value] of Object.entries(attributes)) {
    const leaves = [...wholeStringLeavesOf(value)].filter((leaf) => leaf !== '');
    if (leaves.length === 0) continue;
    if (needles.some((needle) => leavesHoldNeedle(leaves, needle))) names.push(name);
  }
  return names.sort();
}

function finalSnapshotSpellingsOf(
  physicalId: string,
  resourceType: unknown,
  needles: ReadonlySet<string>
): string[] {
  if (
    typeof resourceType !== 'string' ||
    !(ATOMIC_FINAL_SNAPSHOT_TYPES.has(resourceType) || PRE_DELETE_SNAPSHOT_TYPES.has(resourceType))
  ) {
    return [];
  }
  const { prefix, sanitized, kept } = finalSnapshotNameCut(physicalId, resourceType);
  const spellings: string[] = [];
  for (const needle of needles) {
    // Folding must match sanitizeSnapshotBase (without its edge trim and `r` prefix).
    const folded = needle
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-{2,}/g, '-');
    if (folded.length < MIN_NEEDLE_LENGTH) continue;
    for (let at = sanitized.indexOf(folded); at !== -1; at = sanitized.indexOf(folded, at + 1)) {
      if (at >= kept) break;
      if (at + folded.length > kept) spellings.push(prefix);
      else if (folded !== needle) spellings.push(folded);
    }
  }
  return spellings;
}

export type StateNamingSecrets =
  | RecordedSecretValues
  | undefined
  | ((logicalId: string) => RecordedSecretValues | undefined);

function namingBagOf(
  secrets: StateNamingSecrets,
  logicalId: string
): RecordedSecretValues | undefined {
  const bag = typeof secrets === 'function' ? secrets(logicalId) : secrets;
  return bag !== undefined && hasMaskableValues(bag) ? bag : undefined;
}

export function namingSecretsWithRecordedNoEcho(
  base: RecordedSecretValues | undefined,
  recorded: (logicalId: string) => RecordedSecretValues | undefined
): (logicalId: string) => RecordedSecretValues | undefined {
  const memo = new Map<string, RecordedSecretValues | undefined>();
  return (logicalId) => {
    if (memo.has(logicalId)) return memo.get(logicalId);
    const own = recorded(logicalId);
    const bag =
      own === undefined || !hasMaskableValues(own) ? base : unionOfSecretBags([base, own]);
    memo.set(logicalId, bag);
    return bag;
  };
}

export interface SecretNameJudgingBags {
  readonly secrets: RecordedSecretValues | undefined;
  readonly embedded: RecordedSecretValues | undefined;
}

export function secretNamesReadBy(
  logicalId: string,
  record: { properties?: unknown } | undefined,
  resources: Readonly<Record<string, ResourceState>>,
  judge: (logicalId: string) => SecretNameJudgingBags = () => ({
    secrets: undefined,
    embedded: undefined,
  })
): Set<string> {
  const read = new Set<string>();
  const leaves = [...wholeStringLeavesOf(record?.properties)].filter((leaf) => leaf !== '');
  if (leaves.length === 0) return read;
  for (const [otherId, other] of Object.entries(resources)) {
    if (otherId === logicalId) continue;
    const bags = judge(otherId);
    const needles = secretNameNeedlesOf(otherId, other, bags.secrets, {
      embedded: bags.embedded,
    });
    if (needles === undefined) continue;
    for (const needle of needles) {
      if (leavesHoldNeedle(leaves, needle)) read.add(needle);
    }
  }
  return read;
}

function leavesHoldNeedle(leaves: readonly string[], needle: string): boolean {
  return leaves.some(
    (leaf) => leaf === needle || (needle.length >= MIN_NEEDLE_LENGTH && leaf.includes(needle))
  );
}

export function stateSecretNameNeedles(
  resources: Readonly<Record<string, ResourceState>>,
  secrets?: StateNamingSecrets
): (logicalId: string) => ReadonlySet<string> | undefined {
  return (logicalId) =>
    secretNameNeedlesOf(
      logicalId,
      Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined,
      namingBagOf(secrets, logicalId),
      { embedded: undefined }
    );
}

function storedRecordNameNeedles(
  logicalId: string,
  record: ResourceState | undefined,
  secrets: RecordedSecretValues | undefined
): Set<string> | undefined {
  const needles = secretNameNeedlesOf(logicalId, record, secrets, { embedded: undefined });
  if (needles === undefined) return undefined;
  const bag = secrets !== undefined && hasMaskableValues(secrets) ? secrets : undefined;
  const mask = (text: string): string => (bag === undefined ? text : maskSecretsInText(text, bag));
  const folded: RecordedSecretValues = new Map();
  if (bag !== undefined) {
    for (const needle of printingCorpusOf(bag).keys()) {
      recordLogOnlyValue(folded, needle.toLowerCase());
    }
  }
  const maskFolded = (text: string): string =>
    hasMaskableValues(folded) ? maskSecretsInText(text.toLowerCase(), folded) : text.toLowerCase();
  const publicLeaves = [...wholeStringLeavesOf(record?.properties)].filter(
    (leaf) =>
      leaf !== '' &&
      !leaf.includes('{{resolve:') &&
      leaf !== SECRET_MASK &&
      !isSecretDerivedValue(leaf.toLowerCase(), maskFolded) &&
      !isSecretDerivedValue(leaf, mask) &&
      !(bag !== undefined && containsRecordedSecret([bag], leaf))
  );
  for (const needle of [...needles]) {
    if (leavesHoldNeedle(publicLeaves, needle)) needles.delete(needle);
  }
  return needles.size > 0 ? needles : undefined;
}

export function storedSecretNameNeedles(
  resources: Readonly<Record<string, ResourceState>>,
  secrets: StateNamingSecrets,
  bag: RecordedSecretValues = new Map(),
  outputs?: unknown
): RecordedSecretValues {
  const named: Array<[string, ReadonlySet<string>]> = [];
  for (const [logicalId, record] of Object.entries(resources)) {
    const needles = storedRecordNameNeedles(logicalId, record, namingBagOf(secrets, logicalId));
    if (needles !== undefined) named.push([logicalId, needles]);
  }
  if (named.length === 0) return bag;
  const readers: Array<[string | undefined, string[]]> = Object.entries(resources).map(
    ([readerId, record]) => [
      readerId,
      [...wholeStringLeavesOf(record?.properties)].filter((leaf) => leaf !== ''),
    ]
  );
  readers.push([undefined, [...wholeStringLeavesOf(outputs)].filter((leaf) => leaf !== '')]);
  for (const [readerId, leaves] of readers) {
    if (leaves.length === 0) continue;
    for (const [namedId, needles] of named) {
      if (namedId === readerId) continue;
      for (const needle of needles) {
        if (leavesHoldNeedle(leaves, needle)) recordLogOnlyValue(bag, needle);
      }
    }
  }
  return bag;
}

export function secretNamesStoredIn(
  record: { properties?: unknown } | undefined,
  needles: Iterable<string>
): string[] {
  const leaves = [...wholeStringLeavesOf(record?.properties)].filter((leaf) => leaf !== '');
  if (leaves.length === 0) return [];
  return [...needles].filter((needle) => leavesHoldNeedle(leaves, needle));
}

export function secretNamedRecordNeedles(
  resources: Readonly<Record<string, ResourceState>>,
  secrets: StateNamingSecrets,
  bag: RecordedSecretValues = new Map()
): RecordedSecretValues {
  for (const [logicalId, record] of Object.entries(resources)) {
    for (const needle of storedRecordNameNeedles(
      logicalId,
      record,
      namingBagOf(secrets, logicalId)
    ) ?? []) {
      recordLogOnlyValue(bag, needle);
    }
  }
  return bag;
}

/** Judge one union of needles (so none cuts another) from a snapshot of the records taken now. */
export function stackSecretNamesMasker(
  resources: Readonly<Record<string, ResourceState>>,
  secrets: StateNamingSecrets,
  extra: () => ReadonlyArray<RecordedSecretValues | undefined> = () => []
): StackSecretNameMaskerFor {
  const records = structuredClone(resources);
  let needles: RecordedSecretValues | undefined;
  return (own) => (text) =>
    createUnionSecretMasker([
      ...own,
      ...extra(),
      (needles ??= secretNamedRecordNeedles(records, secrets)),
    ])(text);
}

export type StackSecretNameMaskerFor = (
  own: ReadonlyArray<RecordedSecretValues | undefined>
) => (text: string) => string;

export function secretNamePrintingBag(
  logicalId: string,
  resources: Readonly<Record<string, ResourceState>>
): RecordedSecretValues {
  return secretNamePrintingBags(resources, undefined)(logicalId);
}

export function secretNamePrintingBags(
  resources: Readonly<Record<string, ResourceState>>,
  noEchoValues: StateNamingSecrets
): (logicalId: string) => RecordedSecretValues {
  const judged = new Map<string, { record: unknown; needles: Set<string> | undefined }>();
  const needlesOf = (logicalId: string, record: ResourceState | undefined) => {
    const hit = judged.get(logicalId);
    if (hit !== undefined && hit.record === record) return hit.needles;
    // `embedded: undefined`: a stack-wide value found by chance in an id is no evidence; the
    // carried needles mask the value itself.
    const needles = secretNameNeedlesOf(logicalId, record, namingBagOf(noEchoValues, logicalId), {
      embedded: undefined,
    });
    judged.set(logicalId, { record, needles });
    return needles;
  };
  return (logicalId) => {
    const bag: RecordedSecretValues = new Map();
    const secrets = namingBagOf(noEchoValues, logicalId);
    if (secrets !== undefined) carryLogOnlyValues(secrets, bag);
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    for (const needle of needlesOf(logicalId, record) ?? []) recordLogOnlyValue(bag, needle);
    const leaves = [...wholeStringLeavesOf(record?.properties)].filter((leaf) => leaf !== '');
    if (leaves.length === 0) return bag;
    for (const [otherId, other] of Object.entries(resources)) {
      if (otherId === logicalId) continue;
      for (const needle of needlesOf(otherId, other) ?? []) {
        if (leavesHoldNeedle(leaves, needle)) recordLogOnlyValue(bag, needle);
      }
    }
    return bag;
  };
}

export function journaledOrphanPrintingBag(
  ops: readonly {
    logicalId: string;
    resourceType: string;
    physicalId?: string | undefined;
    attemptedProperties?: Record<string, unknown> | undefined;
  }[],
  stateResources: Readonly<Record<string, ResourceState>>,
  noEchoValues?: RecordedSecretValues
): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  const secrets =
    noEchoValues !== undefined && hasMaskableValues(noEchoValues) ? noEchoValues : undefined;
  if (secrets !== undefined) carryLogOnlyValues(secrets, bag);
  const judge = { secrets, embedded: undefined };
  for (const op of ops) {
    const record = {
      resourceType: op.resourceType,
      physicalId: op.physicalId,
      properties: op.attemptedProperties,
    };
    const replaced = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    for (const needle of [
      ...(secretNameNeedlesOf(op.logicalId, record, secrets, judge) ?? []),
      ...(secretNameNeedlesOf(op.logicalId, replaced, secrets, judge) ?? []),
      ...secretNamesReadBy(op.logicalId, record, stateResources, () => judge),
    ]) {
      recordLogOnlyValue(bag, needle);
    }
  }
  return bag;
}

export function completedReplayEntries(
  ops: readonly {
    logicalId: string;
    resourceType: string;
    physicalId?: string | undefined;
    properties?: Record<string, unknown> | undefined;
    previousState?: ResourceState | undefined;
    forwardUnsettledValues?: Record<string, unknown> | undefined;
  }[]
): Array<{
  logicalId: string;
  resourceType: string;
  physicalId?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  attemptedProperties?: Record<string, unknown> | undefined;
}> {
  return ops.flatMap((op) => [
    {
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      physicalId: op.physicalId,
      properties: op.properties,
      attemptedProperties: op.properties,
    },
    ...(op.previousState === undefined
      ? []
      : [
          {
            logicalId: op.logicalId,
            resourceType: op.previousState.resourceType,
            physicalId: op.previousState.physicalId,
            properties: op.previousState.properties,
            attemptedProperties: op.previousState.properties,
          },
        ]),
    ...(op.forwardUnsettledValues === undefined
      ? []
      : [
          {
            logicalId: op.logicalId,
            resourceType: op.resourceType,
            physicalId: op.physicalId,
            properties: op.forwardUnsettledValues,
            attemptedProperties: op.forwardUnsettledValues,
          },
        ]),
  ]);
}

export function orphanRecordsPrintingBag(
  records: readonly unknown[],
  noEchoValues?: RecordedSecretValues
): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  const secrets =
    noEchoValues !== undefined && hasMaskableValues(noEchoValues) ? noEchoValues : undefined;
  if (secrets !== undefined) carryLogOnlyValues(secrets, bag);
  for (const entry of records) {
    if (entry === null || typeof entry !== 'object') continue;
    const { logicalId, state } = entry as { logicalId?: unknown; state?: unknown };
    if (typeof logicalId !== 'string' || state === null || typeof state !== 'object') continue;
    for (const needle of secretNameNeedlesOf(logicalId, state, secrets, {
      embedded: undefined,
    }) ?? []) {
      recordLogOnlyValue(bag, needle);
    }
  }
  return bag;
}

export const ORPHAN_COMMAND_LABEL = 'To orphan it: ';

/**
 * Mask runs as one text so multi-line needles match; leave `To orphan it:` lines so the command
 * stays pasteable.
 */
function maskOutsideCommandLines(message: string, mask: (text: string) => string): string {
  const out: string[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    // Also mask per line: a needle under the substring floor only matches a whole line.
    const masked = mask(run.join('\n'))
      .split('\n')
      .map((line) => (mask(line) === SECRET_MASK ? SECRET_MASK : line));
    out.push(masked.join('\n'));
    run = [];
  };
  for (const line of message.split('\n')) {
    if (line.startsWith(ORPHAN_COMMAND_LABEL)) {
      flush();
      out.push(line);
    } else {
      run.push(line);
    }
  }
  flush();
  return out.join('\n');
}

// Mask only human-authored text; the event's physicalId stays exact, since cleanup needs it.
export function maskEventTextWithBoundBags<
  T extends { error?: { message?: string; ownLines?: boolean }; reason?: string },
>(event: T): T {
  if (event.reason === undefined && event.error === undefined) return event;
  const mask = currentLogLineMasker();
  if (mask === undefined) return event;
  const masked: T = { ...event };
  if (masked.error?.message) {
    const message =
      masked.error.ownLines === true
        ? maskOutsideCommandLines(masked.error.message, mask)
        : mask(masked.error.message);
    masked.error = { ...masked.error, message };
  }
  if (masked.reason) masked.reason = mask(masked.reason);
  return masked;
}

export function journalOpBags(op: {
  properties?: unknown;
  attemptedProperties?: unknown;
  previousState?: { properties?: unknown } | undefined;
  forwardUnsettledValues?: unknown;
}): unknown[] {
  return [
    op.properties,
    op.attemptedProperties,
    op.previousState?.properties,
    op.forwardUnsettledValues,
  ].filter((bag) => bag !== undefined);
}
