import type { S3StateBackend } from '../state/s3-state-backend.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';
import { STATE_FILE_SUFFIX, parseStateKey } from '../cli/commands/state-file-keys.js';
import { isReadableBag } from '../types/state.js';

const ACCESS_KEY = 'AWS::IAM::AccessKey';
const READ_CONCURRENCY = 8;
const RETAINED_FILE_SUFFIX = '/retained.json';
const JOURNAL_FILE_SUFFIX = '/rollback-journal.json';

export type KeyRecordsBackend = Pick<S3StateBackend, 'listRawKeys' | 'getRawObject'> & {
  config: { prefix: string };
};

export interface StateRef {
  key: string;
  prefix: string;
  stackName: string;
  /** Absent for a legacy-layout record. */
  region: string | undefined;
  /** Under the reading backend's own prefix. */
  ownPrefix: boolean;
  /** `retained.json`: what a delete or destroy of the stack kept in AWS. */
  retained?: true;
  /** `rollback-journal.json`: a failed create it keeps under a Retain policy. */
  journal?: true;
}

/**
 * A record naming an access key: a resource, a replaced copy, one kept for readers, or one a
 * Retain left in AWS (a rollback's orphan, or `retained.json`).
 */
export interface KeyRecord {
  keyId: string;
  ref: StateRef;
  kind: 'current' | 'replaced' | 'kept' | 'retained';
  logicalId: string;
  record: { physicalId: unknown; properties?: unknown };
}

export interface KeyRecordsScan {
  records: KeyRecord[];
  /** Set when a listing or a state could not be read: the scan is then incomplete. */
  unreadable?: { stacks: StateRef[]; detail: string };
}

function refOf(key: string, ownPrefix: string): StateRef {
  const retained = key.endsWith(RETAINED_FILE_SUFFIX);
  const journal = key.endsWith(JOURNAL_FILE_SUFFIX);
  const suffix = retained
    ? RETAINED_FILE_SUFFIX
    : journal
      ? JOURNAL_FILE_SUFFIX
      : STATE_FILE_SUFFIX;
  const { stack, region } = parseStateKey(key, suffix, ownPrefix);
  const tail = region === undefined ? `/${stack}${suffix}` : `/${stack}/${region}${suffix}`;
  const prefix = key.endsWith(tail) ? key.slice(0, -tail.length) : '';
  return {
    key,
    prefix,
    stackName: stack,
    region,
    ownPrefix: prefix === ownPrefix,
    ...(retained && { retained: true as const }),
    ...(journal && { journal: true as const }),
  };
}

/** Every state in a bucket, parsed; a state that could not be read carries why. */
export interface BucketStates {
  states: Array<{ ref: StateRef; state?: unknown; failure?: unknown }>;
  listingFailure?: unknown;
}

/**
 * Lists and reads every `state.json`, `retained.json` and `rollback-journal.json` in the bucket, at
 * any prefix depth.
 */
export async function loadBucketStates(
  backend: KeyRecordsBackend,
  skip?: (ref: StateRef) => boolean
): Promise<BucketStates> {
  const ownPrefix = backend.config.prefix;
  let refs: StateRef[];
  try {
    refs = (await backend.listRawKeys('', true))
      .filter((key) =>
        [STATE_FILE_SUFFIX, RETAINED_FILE_SUFFIX, JOURNAL_FILE_SUFFIX].some((s) => key.endsWith(s))
      )
      .map((key) => refOf(key, ownPrefix))
      .filter((ref) => skip?.(ref) !== true);
  } catch (error) {
    return { states: [], listingFailure: error };
  }
  const states: BucketStates['states'] = [];
  for (let at = 0; at < refs.length; at += READ_CONCURRENCY) {
    const batch = refs.slice(at, at + READ_CONCURRENCY);
    const reads = await Promise.allSettled(
      batch.map(async (ref) => {
        const body = await backend.getRawObject(ref.key);
        // A listed state that is gone may have moved (a layout migration) with its records.
        if (body === null) throw new Error('it disappeared after the bucket listing');
        try {
          return JSON.parse(body) as unknown;
        } catch {
          // Never the parser's text: it quotes the state's bytes.
          throw new Error('it is not valid JSON');
        }
      })
    );
    reads.forEach((read, i) => {
      const ref = batch[i]!;
      states.push(
        read.status === 'fulfilled' ? { ref, state: read.value } : { ref, failure: read.reason }
      );
    });
  }
  return { states };
}

/** The records of `keyIds` in loaded states; an unreadable state or listing marks the scan. */
export function keyRecordsIn(loaded: BucketStates, keyIds: ReadonlySet<string>): KeyRecordsScan {
  if (loaded.listingFailure !== undefined) {
    return {
      records: [],
      unreadable: { stacks: [], detail: describeAwsFailure(loaded.listingFailure).detail },
    };
  }
  const records: KeyRecord[] = [];
  const failed: StateRef[] = [];
  let firstFailure: unknown;
  for (const { ref, state, failure } of loaded.states) {
    const found = failure === undefined ? recordsIn(state, ref, keyIds) : undefined;
    if (found === undefined) {
      failed.push(ref);
      firstFailure ??= failure ?? new Error('it holds a record cdkd cannot read');
      continue;
    }
    records.push(...found);
  }
  return failed.length === 0
    ? { records }
    : { records, unreadable: { stacks: failed, detail: describeAwsFailure(firstFailure).detail } };
}

/** Every record any state in this bucket holds for one of `keyIds`. */
export async function readAccessKeyRecords(
  backend: KeyRecordsBackend,
  keyIds: ReadonlySet<string>,
  skip?: (ref: StateRef) => boolean
): Promise<KeyRecordsScan> {
  return keyRecordsIn(await loadBucketStates(backend, skip), keyIds);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** No type, and no access key id, holds whitespace: one that does was edited and names nothing. */
const wellFormed = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !/\s/.test(value);

/**
 * The key id a record names, `null` for another type; `undefined` when it cannot be told, which
 * an empty or whitespace-bearing type or key id is.
 */
function keyIdOf(resourceType: unknown, physicalId: unknown): string | null | undefined {
  if (!wellFormed(resourceType)) return undefined;
  if (resourceType !== ACCESS_KEY) return null;
  return wellFormed(physicalId) ? physicalId : undefined;
}

function keyIdIn(record: unknown): string | null | undefined {
  return isObject(record) ? keyIdOf(record['resourceType'], record['physicalId']) : undefined;
}

/** A file's records of `keyIds`, by type and id alone; `undefined` when any is unreadable. */
function recordsIn(
  file: unknown,
  ref: StateRef,
  keyIds: ReadonlySet<string>
): KeyRecord[] | undefined {
  if (!isObject(file)) return undefined;
  if (ref.journal === true) return journalIn(file, ref, keyIds);
  return ref.retained === true ? retainedIn(file, ref, keyIds) : stateRecordsIn(file, ref, keyIds);
}

/** A journal's failed ops kept under a Retain policy; a malformed segment or op is unreadable. */
function journalIn(
  file: Record<string, unknown>,
  ref: StateRef,
  keyIds: ReadonlySet<string>
): KeyRecord[] | undefined {
  if (!Array.isArray(file['segments'])) return undefined;
  const found: KeyRecord[] = [];
  for (const segment of file['segments'] as unknown[]) {
    if (!isObject(segment)) return undefined;
    const ops = segment['failedOperations'];
    if (ops === undefined) continue;
    if (!Array.isArray(ops)) return undefined;
    for (const op of ops as unknown[]) {
      // A failed create AWS gave no id to made no key.
      if (isObject(op) && op['physicalId'] === undefined) continue;
      const id = keyIdIn(op);
      if (id === undefined) return undefined;
      const o = op as Record<string, unknown>;
      if (id === null || !keyIds.has(id) || o['deletionPolicy'] !== 'Retain') continue;
      found.push({
        keyId: id,
        ref,
        kind: 'retained',
        logicalId: typeof o['logicalId'] === 'string' ? o['logicalId'] : '(unnamed)',
        record: { physicalId: id },
      });
    }
  }
  return found;
}

function retainedIn(
  file: Record<string, unknown>,
  ref: StateRef,
  keyIds: ReadonlySet<string>
): KeyRecord[] | undefined {
  if (file['retainedVersion'] !== 1 || !Array.isArray(file['resources'])) return undefined;
  const found: KeyRecord[] = [];
  for (const entry of file['resources'] as unknown[]) {
    const id = keyIdIn(entry);
    if (id === undefined) return undefined;
    if (id === null || !keyIds.has(id)) continue;
    const e = entry as Record<string, unknown>;
    found.push({
      keyId: id,
      ref,
      kind: 'retained',
      logicalId: typeof e['logicalId'] === 'string' ? e['logicalId'] : '(unnamed)',
      record: { physicalId: id },
    });
  }
  return found;
}

function stateRecordsIn(
  state: Record<string, unknown>,
  ref: StateRef,
  keyIds: ReadonlySet<string>
): KeyRecord[] | undefined {
  const { resources, supersededResources, orphans } = state;
  if (!isReadableBag(resources)) return undefined;
  const found: KeyRecord[] = [];
  for (const [logicalId, record] of Object.entries(resources as Record<string, unknown>)) {
    const id = keyIdIn(record);
    if (id === undefined) return undefined;
    if (id === null || !keyIds.has(id)) continue;
    found.push({
      keyId: id,
      ref,
      kind: 'current',
      logicalId,
      record: record as KeyRecord['record'],
    });
  }
  for (const [list, kindOf] of [
    [
      supersededResources,
      (e: Record<string, unknown>) =>
        e['heldForCredentialReaders'] !== undefined ? 'kept' : 'replaced',
    ],
    [orphans, () => 'retained'],
  ] as const) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return undefined;
    for (const entry of list as unknown[]) {
      if (!isObject(entry)) return undefined;
      const id = keyIdIn(entry['state']);
      if (id === undefined) return undefined;
      if (id === null || !keyIds.has(id)) continue;
      found.push({
        keyId: id,
        ref,
        kind: kindOf(entry) as KeyRecord['kind'],
        logicalId: typeof entry['logicalId'] === 'string' ? entry['logicalId'] : '(unnamed)',
        record: entry['state'] as KeyRecord['record'],
      });
    }
  }
  return found;
}

/** Where a record lives, for a message. */
export function describeStateRef(ref: StateRef): string {
  return (
    safeMsg`stack ${displayStackName(ref.stackName)} (${ref.region ?? 'legacy layout'})` +
    (ref.ownPrefix ? '' : safeMsg` under state prefix ${displayIdent(ref.prefix)}`)
  );
}

/** The stacks a scan could not read, and how to inspect them. */
export function unreadableStatesText(stacks: readonly StateRef[]): {
  what: string;
  repair: string;
} {
  if (stacks.length === 0) {
    return {
      what: 'the state bucket listing',
      repair: 'Retry once the state bucket can be listed.',
    };
  }
  const named = stacks.map(
    (ref) =>
      safeMsg`${displayStackName(ref.stackName)} (${ref.region ?? 'legacy layout'}` +
      (ref.ownPrefix ? ')' : safeMsg`, state prefix ${displayIdent(ref.prefix)})`)
  );
  return {
    what: `the state of ${named.join(', ')}`,
    repair:
      `Inspect each with ${pasteableCommand('cdkd state show', [{ hole: 'stack' }, { flag: '--stack-region', hole: 'region' }]).command} ` +
      `(with --state-prefix for another prefix), repair or remove the unreadable record, then retry.`,
  };
}
