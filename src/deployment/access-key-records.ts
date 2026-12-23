import type { S3StateBackend } from '../state/s3-state-backend.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';
import {
  STATE_FILE_SUFFIX,
  listAllStateKeys,
  parseStateKey,
} from '../cli/commands/state-file-keys.js';

const ACCESS_KEY = 'AWS::IAM::AccessKey';
const READ_CONCURRENCY = 8;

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
}

/** A state record naming an access key: as a resource, a replaced copy, or kept for readers. */
export interface KeyRecord {
  keyId: string;
  ref: StateRef;
  kind: 'current' | 'replaced' | 'kept';
  logicalId: string;
  record: { physicalId: unknown; properties?: unknown };
}

export interface KeyRecordsScan {
  records: KeyRecord[];
  /** Set when a listing or a state could not be read: the scan is then incomplete. */
  unreadable?: { stacks: StateRef[]; detail: string };
}

function refOf(key: string, ownPrefix: string): StateRef {
  const { stack, region } = parseStateKey(key, STATE_FILE_SUFFIX, ownPrefix);
  const tail =
    region === undefined
      ? `/${stack}${STATE_FILE_SUFFIX}`
      : `/${stack}/${region}${STATE_FILE_SUFFIX}`;
  const prefix = key.endsWith(tail) ? key.slice(0, -tail.length) : '';
  return { key, prefix, stackName: stack, region, ownPrefix: prefix === ownPrefix };
}

/** Every state in a bucket, parsed; a state that could not be read carries why. */
export interface BucketStates {
  states: Array<{ ref: StateRef; state?: unknown; failure?: unknown }>;
  listingFailure?: unknown;
}

/** Lists and reads every `state.json` in the bucket, at any prefix depth. */
export async function loadBucketStates(
  backend: KeyRecordsBackend,
  skip?: (ref: StateRef) => boolean
): Promise<BucketStates> {
  const ownPrefix = backend.config.prefix;
  let refs: StateRef[];
  try {
    refs = (await listAllStateKeys(backend))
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
  value !== null && typeof value === 'object';

/** The key id a record names, `null` for another type; `undefined` when it cannot be told. */
function keyIdIn(record: unknown): string | null | undefined {
  if (!isObject(record) || typeof record['resourceType'] !== 'string') return undefined;
  if (record['resourceType'] !== ACCESS_KEY) return null;
  return typeof record['physicalId'] === 'string' ? record['physicalId'] : undefined;
}

/** `state`'s records of `keyIds`, by id and type alone; `undefined` when a record is unreadable. */
function recordsIn(
  state: unknown,
  ref: StateRef,
  keyIds: ReadonlySet<string>
): KeyRecord[] | undefined {
  if (!isObject(state)) return undefined;
  const found: KeyRecord[] = [];
  const { resources, supersededResources } = state;
  if (resources !== undefined && !isObject(resources)) return undefined;
  for (const [logicalId, record] of Object.entries(resources ?? {})) {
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
  if (supersededResources !== undefined && !Array.isArray(supersededResources)) return undefined;
  for (const entry of (supersededResources ?? []) as unknown[]) {
    if (!isObject(entry)) return undefined;
    const id = keyIdIn(entry['state']);
    if (id === undefined) return undefined;
    if (id === null || !keyIds.has(id)) continue;
    found.push({
      keyId: id,
      ref,
      kind: entry['heldForCredentialReaders'] !== undefined ? 'kept' : 'replaced',
      logicalId: typeof entry['logicalId'] === 'string' ? entry['logicalId'] : '(unnamed)',
      record: entry['state'] as KeyRecord['record'],
    });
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
