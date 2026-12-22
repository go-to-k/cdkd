import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { StackState } from '../types/state.js';
import { supersededResourcesOf } from './superseded-resources.js';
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

/**
 * Every record any state in this bucket holds for one of `keyIds`: every `state.json` key, at any
 * prefix depth. `skip` leaves out a state the caller reads itself.
 */
export async function readAccessKeyRecords(
  backend: KeyRecordsBackend,
  keyIds: ReadonlySet<string>,
  skip?: (ref: StateRef) => boolean
): Promise<KeyRecordsScan> {
  const ownPrefix = backend.config.prefix;
  let refs: StateRef[];
  try {
    refs = (await listAllStateKeys(backend))
      .map((key) => refOf(key, ownPrefix))
      .filter((ref) => skip?.(ref) !== true);
  } catch (error) {
    return { records: [], unreadable: { stacks: [], detail: describeAwsFailure(error).detail } };
  }
  const records: KeyRecord[] = [];
  const failed: StateRef[] = [];
  let firstFailure: unknown;
  for (let at = 0; at < refs.length; at += READ_CONCURRENCY) {
    const batch = refs.slice(at, at + READ_CONCURRENCY);
    const reads = await Promise.allSettled(
      batch.map(async (ref) => {
        const body = await backend.getRawObject(ref.key);
        return body === null ? undefined : (JSON.parse(body) as StackState);
      })
    );
    reads.forEach((read, i) => {
      const ref = batch[i]!;
      if (read.status === 'rejected') {
        failed.push(ref);
        firstFailure ??= read.reason;
        return;
      }
      records.push(...recordsIn(read.value, ref, keyIds));
    });
  }
  return failed.length === 0
    ? { records }
    : { records, unreadable: { stacks: failed, detail: describeAwsFailure(firstFailure).detail } };
}

function recordsIn(
  state: StackState | undefined,
  ref: StateRef,
  keyIds: ReadonlySet<string>
): KeyRecord[] {
  const found: KeyRecord[] = [];
  const resources = state?.resources;
  for (const [logicalId, record] of Object.entries(
    resources !== null && typeof resources === 'object' ? resources : {}
  )) {
    const id = (record as { physicalId?: unknown } | undefined)?.physicalId;
    if (typeof id !== 'string' || !keyIds.has(id)) continue;
    if ((record as { resourceType?: unknown }).resourceType !== ACCESS_KEY) continue;
    found.push({ keyId: id, ref, kind: 'current', logicalId, record });
  }
  for (const entry of supersededResourcesOf(state)) {
    const id = entry.state.physicalId;
    if (!keyIds.has(id) || entry.state.resourceType !== ACCESS_KEY) continue;
    found.push({
      keyId: id,
      ref,
      kind: entry.heldForCredentialReaders !== undefined ? 'kept' : 'replaced',
      logicalId: entry.logicalId,
      record: entry.state,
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
