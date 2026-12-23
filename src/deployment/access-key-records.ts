import type { S3StateBackend } from '../state/s3-state-backend.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';
import { STATE_FILE_SUFFIX, parseStateKey } from '../cli/commands/state-file-keys.js';
import { ACCESS_KEY as ACCESS_KEY_TYPE, keyRecordsInFile } from '../state/kept-access-keys.js';

const KEYLESS: unique symbol = Symbol('keyless');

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
  // A file deleted after the listing moved its kept keys first (a destroy keeps them in
  // `retained.json`), so a fresh listing finds them; never read the gap as no record.
  for (let attempt = 1; ; attempt++) {
    const { vanished, ...loaded } = await loadBucketStatesOnce(backend, skip);
    if (vanished !== true || attempt >= LISTING_ATTEMPTS) return loaded;
  }
}

const LISTING_ATTEMPTS = 3;

async function loadBucketStatesOnce(
  backend: KeyRecordsBackend,
  skip?: (ref: StateRef) => boolean
): Promise<BucketStates & { vanished?: boolean }> {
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
  let vanished = false;
  for (let at = 0; at < refs.length; at += READ_CONCURRENCY) {
    const batch = refs.slice(at, at + READ_CONCURRENCY);
    const reads = await Promise.allSettled(
      batch.map(async (ref) => {
        const body = await backend.getRawObject(ref.key);
        if (body === null) {
          vanished = true;
          throw new Error('it disappeared after the bucket listing');
        }
        // A file whose text never names the type records no access key, whatever its shape.
        if (!body.includes(ACCESS_KEY_TYPE)) return KEYLESS;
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
  return { states, vanished };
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

/** A file's records of `keyIds`, by type and id alone; `undefined` when any is unreadable. */
function recordsIn(
  file: unknown,
  ref: StateRef,
  keyIds: ReadonlySet<string>
): KeyRecord[] | undefined {
  if (file === KEYLESS) return [];
  const kind = ref.journal === true ? 'journal' : ref.retained === true ? 'retained' : 'state';
  const records = keyRecordsInFile(file, kind);
  return records
    ?.filter((r) => keyIds.has(r.keyId))
    .map(({ keyId, kind: k, logicalId, record }) => ({ keyId, ref, kind: k, logicalId, record }));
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
