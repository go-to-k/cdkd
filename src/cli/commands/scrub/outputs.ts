import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  redactForState,
  carryLogOnlyValues,
  MIN_NEEDLE_LENGTH,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { displayIdent, displayStackName } from '../../../utils/display-safe.js';
import type { StateImportEntry, StateOutputReadEntry } from '../../../types/state.js';
import { producerNameIsUnresolved } from '../recreate-downstream-consumers.js';
import { isWholeSecretReferenceToken } from '../../../analyzer/outputs-diff.js';

/**
 * Keep the MIN_NEEDLE_LENGTH floor: with no position source a short value rewrites unrelated
 * outputs that consumers read verbatim.
 */
export function allRecordedSecrets(
  outputSecrets: RecordedSecretValues,
  perResourceSecrets: ReadonlyMap<string, RecordedSecretValues>,
  /**
   * Required, not optional: the error boundary needs orphan needles, even partly filled, to mask
   * plaintext in cause chains.
   */
  orphanSecrets: ReadonlyMap<string, RecordedSecretValues>
): RecordedSecretValues {
  const union: RecordedSecretValues = new Map();
  // Log-only needles are keyed by map instance, so copying entries drops them; carry them for the
  // consumers that print.
  for (const recorded of perResourceSecrets.values()) {
    for (const [value, expression] of recorded) union.set(value, expression);
    carryLogOnlyValues(recorded, union);
  }
  // Fold orphan bags before `outputSecrets`: the outputs' expression must win a value collision.
  for (const recorded of orphanSecrets.values()) {
    for (const [value, expression] of recorded) union.set(value, expression);
  }
  for (const [value, expression] of outputSecrets) union.set(value, expression);
  carryLogOnlyValues(outputSecrets, union);
  for (const value of union.keys()) {
    if (value.length < MIN_NEEDLE_LENGTH) union.delete(value);
  }
  return union;
}

/**
 * Scan only unaccounted keys, and their STORED value: rescanning an inserted `{{resolve:}}` token
 * can corrupt it.
 */
export function redactUnaccountedOutputs(
  positioned: Record<string, unknown> | undefined,
  stored: Record<string, unknown> | undefined,
  accountedKeys: ReadonlySet<string>,
  secrets: RecordedSecretValues
): Record<string, unknown> | undefined {
  if (secrets.size === 0 || !positioned || !stored) return positioned;
  let repaired: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(stored)) {
    if (accountedKeys.has(key)) continue;
    const next = redactForState(value, { provenance: 'value-scan', secrets: secrets });
    // Compare by JSON, not identity: the value scan clones every object and array it walks.
    if (JSON.stringify(next) === JSON.stringify(value)) continue;
    repaired ??= { ...positioned };
    repaired[key] = next;
  }
  return repaired ?? positioned;
}

/**
 * Never drop a live export alias: drop a possible alias only when every declared `Export.Name` was
 * reproduced.
 */
export function planUnnamedOutputDrop(input: {
  stored: Record<string, unknown>;
  rewritten: Record<string, unknown>;
  accountedKeys: ReadonlySet<string>;
  /**
   * Keys whose name holds a secret are never dropped: the exports index still publishes them and
   * the report keeps `--fail` red.
   */
  reportedKeys?: ReadonlySet<string>;
  exportNames: unknown;
  everyExportAliasReproduced: boolean;
}): { drop: string[]; keep: string[] } {
  const drop: string[] = [];
  const keep: string[] = [];
  const knownExportNames = knownExportNamesOf(input.exportNames);
  for (const key of Object.keys(input.stored)) {
    if (input.accountedKeys.has(key) || input.reportedKeys?.has(key)) continue;
    const value = input.stored[key];
    const now = Object.hasOwn(input.rewritten, key) ? input.rewritten[key] : undefined;
    // Keep rewritten keys: the exports-index step needs them to converge its entry, else plaintext
    // stays in `exports.json`.
    if (JSON.stringify(now) !== JSON.stringify(value)) continue;
    if (!mayHoldPlaintext(value)) continue;
    const mayBeAlias = knownExportNames === undefined || knownExportNames.has(key);
    if (!mayBeAlias || input.everyExportAliasReproduced) drop.push(key);
    else keep.push(key);
  }
  return { drop, keep };
}

export function knownExportNamesOf(exportNames: unknown): ReadonlySet<string> | undefined {
  return Array.isArray(exportNames) && exportNames.every((n) => typeof n === 'string')
    ? new Set(exportNames as string[])
    : undefined;
}

function mayHoldPlaintext(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0 && !isWholeSecretReferenceToken(value);
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value as Record<string, unknown>).some(mayHoldPlaintext);
}

export function addStoredStringLeaves(value: unknown, into: RecordedSecretValues): void {
  if (typeof value === 'string') {
    if (value.length > 0) into.set(value, '<stored output value withheld as possible plaintext>');
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const member of Object.values(value as Record<string, unknown>)) {
    addStoredStringLeaves(member, into);
  }
}

export interface DroppedOutputReader {
  consumerStack: string;
  consumerRegion: string;
  key: string | undefined;
  intrinsic: 'Fn::ImportValue' | 'Fn::GetStackOutput';
  damaged?: true;
  legacy?: true;
}

export interface ConsumerRecord {
  stackName: string;
  region: string;
  version?: unknown;
  imports: unknown;
  outputReads: unknown;
}

const IMPORTS_SCHEMA_VERSION = 4;
const OUTPUT_READS_SCHEMA_VERSION = 8;
const CONSUMER_RECORD_READ_CONCURRENCY = 16;

/** Must throw on any unreadable record: the caller then keeps every key it meant to drop. */
export async function readConsumerRecords(
  stateBackend: Pick<S3StateBackend, 'getState' | 'listStacks'>,
  fallbackRegion: string
): Promise<ConsumerRecord[]> {
  const refs = await stateBackend.listStacks();
  const records: ConsumerRecord[] = [];
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < refs.length) {
      const ref = refs[next++]!;
      const region = ref.region ?? fallbackRegion;
      let got: Awaited<ReturnType<typeof stateBackend.getState>>;
      try {
        got = await stateBackend.getState(ref.stackName, region);
      } catch (err) {
        failed = true;
        throw err;
      }
      // A listed record that reads as absent is unreadable, not "no reads": fail closed.
      if (!got) {
        failed = true;
        throw new Error(
          `${displayStackName(ref.stackName)} (${displayIdent(region)}) is listed but its state record could not be read`
        );
      }
      records.push({
        stackName: ref.stackName,
        region,
        version: got.state.version,
        imports: got.state.imports,
        outputReads: got.state.outputReads,
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONSUMER_RECORD_READ_CONCURRENCY, refs.length) }, worker)
  );
  return records.sort(
    (a, b) => a.stackName.localeCompare(b.stackName) || a.region.localeCompare(b.region)
  );
}

/**
 * Fail closed: a redacted key or producer name, or a non-string `sourceRegion`, counts as a read;
 * a malformed list or entry throws.
 */
export function findDroppedOutputReaders(
  producerStack: string,
  producerRegion: string,
  keys: ReadonlySet<string>,
  records: readonly ConsumerRecord[]
): DroppedOutputReader[] {
  const region = canonicalizeRegion(producerRegion);
  const regionMayMatch = (value: unknown): boolean =>
    typeof value !== 'string' || canonicalizeRegion(value) === region;
  const entriesOf = (value: unknown, field: string, stackName: string): object[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((e) => e === null || typeof e !== 'object')) {
      throw new Error(
        `the ${field} list of ${displayStackName(stackName)}'s state record is not readable`
      );
    }
    return value as object[];
  };
  const readers: DroppedOutputReader[] = [];
  for (const record of records) {
    if (record.stackName === producerStack && canonicalizeRegion(record.region) === region) {
      continue;
    }
    const reader = (
      key: string | undefined,
      intrinsic: DroppedOutputReader['intrinsic'],
      damaged = false,
      legacy = false
    ): void => {
      readers.push({
        consumerStack: record.stackName,
        consumerRegion: record.region,
        key,
        intrinsic,
        ...(damaged && { damaged: true as const }),
        ...(legacy && { legacy: true as const }),
      });
    };
    // A record older than the field, or with a non-numeric version, has unknown reads, not none.
    const version = typeof record.version === 'number' ? record.version : 0;
    if (version < IMPORTS_SCHEMA_VERSION) reader(undefined, 'Fn::ImportValue', false, true);
    if (version < OUTPUT_READS_SCHEMA_VERSION) {
      reader(undefined, 'Fn::GetStackOutput', false, true);
    }
    const matchKey = (name: unknown, intrinsic: DroppedOutputReader['intrinsic']): void => {
      if (typeof name === 'string' && keys.has(name)) reader(name, intrinsic);
      else if (typeof name !== 'string' || producerNameIsUnresolved(name)) {
        reader(undefined, intrinsic, typeof name !== 'string');
      }
    };
    for (const entry of entriesOf(record.imports, 'imports', record.stackName)) {
      const e = entry as Partial<StateImportEntry>;
      if (typeof e.sourceStack === 'string' && e.sourceStack !== producerStack) continue;
      if (!regionMayMatch(e.sourceRegion)) continue;
      if (typeof e.sourceStack !== 'string') {
        reader(undefined, 'Fn::ImportValue', true);
        continue;
      }
      matchKey(e.exportName, 'Fn::ImportValue');
    }
    for (const entry of entriesOf(record.outputReads, 'outputReads', record.stackName)) {
      const e = entry as Partial<StateOutputReadEntry>;
      if (!regionMayMatch(e.sourceRegion)) continue;
      const source = e.sourceStack;
      if (typeof source !== 'string') {
        reader(undefined, 'Fn::GetStackOutput', true);
        continue;
      }
      if (source !== producerStack && !producerNameIsUnresolved(source)) continue;
      matchKey(e.outputName, 'Fn::GetStackOutput');
    }
  }
  return readers;
}
