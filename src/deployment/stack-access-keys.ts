import { AsyncLocalStorage } from 'node:async_hooks';
import { safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { stateOrphanRecordRemedy } from '../provisioning/state-orphan-remedy.js';
import {
  describeStateRef,
  keyRecordsIn,
  loadBucketStates,
  unreadableStatesText,
  type BucketStates,
  type KeyRecordsBackend,
  type KeyRecordsScan,
} from './access-key-records.js';
import { journalKeyRows } from '../state/kept-access-keys.js';

/**
 * Reads which states in the operation's bucket record any of `keyIds`; `fresh` re-reads the
 * bucket instead of the operation's first read.
 */
export type KeyRecordsReader = (
  keyIds: ReadonlySet<string>,
  options?: { fresh?: boolean }
) => Promise<KeyRecordsScan>;

function completeRead(loaded: BucketStates): boolean {
  return loaded.listingFailure === undefined && loaded.states.every((s) => s.failure === undefined);
}

/** The reader over every stack of `backend`'s bucket, every prefix, read once per operation. */
export function bucketKeyRecords(backend: KeyRecordsBackend): KeyRecordsReader {
  let first: Promise<BucketStates> | undefined;
  return async (keyIds, options) => {
    const pending =
      options?.fresh === true ? loadBucketStates(backend) : (first ??= loadBucketStates(backend));
    const loaded = await pending;
    // A failed read is asked again next time, never served from the cache.
    if (first === pending && !completeRead(loaded)) first = undefined;
    return keyRecordsIn(loaded, keyIds);
  };
}

/** A state of the operating stack, read only when a key or user delete asks. */
interface StateSource {
  resources?: unknown;
  supersededResources?: unknown;
  orphans?: unknown;
}

/** One stack operation's view of the access keys it keeps for readers. */
interface StackAccessKeys {
  readonly explicitDestroy: boolean;
  readonly sources: StateSource[];
  /** Keys this operation keeps for readers before any state records the hold. */
  readonly held: Set<string>;
  /** Keys any Retain arm of the operation, nested stacks included, left in AWS. */
  readonly retained: Set<string>;
  readonly records: KeyRecordsReader | undefined;
  /** Writes a kept key to the stack's `retained.json`; throws when it cannot. */
  readonly keep: KeptKeyWriter | undefined;
  readonly kept: Set<string>;
  /** Keys the journal at the operation's start holds for readers: its rollback would keep them. */
  readonly journalHeld: Set<string>;
  /** Keys this operation, nested stacks included, deleted or found gone. */
  readonly deleted: Set<string>;
}

export type KeptKeyWriter = (entry: {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  heldForCredentialReaders?: true;
}) => Promise<void>;

const scope = new AsyncLocalStorage<StackAccessKeys>();

/** When the journal segment a replay reverts was written: no rollback of it made a key earlier. */
const replaySegmentStart = new AsyncLocalStorage<number>();

export function withReplaySegmentStart<T>(writtenAtMs: number, fn: () => T): T {
  return Number.isFinite(writtenAtMs) ? replaySegmentStart.run(writtenAtMs, fn) : fn();
}

export function currentReplaySegmentStart(): number | undefined {
  return replaySegmentStart.getStore();
}

const ACCESS_KEY = 'AWS::IAM::AccessKey';

/**
 * Runs one stack's deploy, destroy or rollback. An access key delete inside skips a key the stack
 * holds for readers, except on `explicitDestroy`; with no scope it deletes none. `records` reads
 * the state bucket; a nested scope inherits its parent's.
 */
export function withStackAccessKeys<T>(
  explicitDestroy: boolean,
  fn: () => T,
  records?: KeyRecordsReader,
  keep?: KeptKeyWriter
): T {
  const parent = scope.getStore();
  const inherited = records ?? parent?.records;
  const retained = parent?.retained ?? new Set<string>();
  return scope.run(
    {
      explicitDestroy,
      sources: [],
      held: new Set(),
      retained,
      records: inherited,
      keep,
      kept: new Set(),
      journalHeld: new Set(),
      deleted: parent?.deleted ?? new Set<string>(),
    },
    fn
  );
}

/** Adds a state the operating stack loaded or writes; read only when a key delete asks. */
export function recordStackAccessKeys(state: StateSource | undefined): void {
  if (state !== undefined && state !== null) scope.getStore()?.sources.push(state);
}

/** A key the operation keeps for readers: no delete but the stack's explicit destroy takes it. */
export function noteHeldAccessKey(keyId: string): void {
  scope.getStore()?.held.add(keyId);
}

/**
 * The one way to keep an access key: noted first, so no later step of the operation deletes it
 * even if the write fails, then written to `retained.json`; throws on a failed write. Other types
 * are untouched.
 */
export async function keepRetainedAccessKeys(
  resourceType: unknown,
  logicalId: string,
  ...ids: unknown[]
): Promise<void> {
  const keys = scope.getStore();
  const found = ids.flatMap((physicalId) => keyIdOf({ resourceType, physicalId }) ?? []);
  if (keys === undefined || found.length === 0) return;
  for (const id of found) keys.retained.add(id);
  // Only a `--dry-run` scope has no writer: it saves no state that could drop a record.
  if (keys.keep === undefined) return;
  for (const id of found) {
    if (keys.kept.has(id)) continue;
    await keys.keep({ logicalId, resourceType: ACCESS_KEY, physicalId: id });
    keys.kept.add(id);
  }
}

/** Whether a kept key would be written: a scope with a writer (none under `--dry-run`). */
export function keptKeyWriterBound(): boolean {
  return scope.getStore()?.keep !== undefined;
}

/** Notes kept keys in memory only; the caller has made their durable record. */
export function noteKeptAccessKeys(ids: readonly string[]): void {
  const keys = scope.getStore();
  for (const id of ids) keys?.retained.add(id);
}

/** The journal's kept keys: protected before the operation's first delete. */
export function noteJournalKeptAccessKeys(journal: unknown): void {
  const keys = scope.getStore();
  if (keys === undefined) return;
  for (const row of journalKeyRows(journal))
    (row.held ? keys.journalHeld : keys.retained).add(row.keyId);
}

/** An access key this operation deleted, or found already gone. */
export function noteAccessKeyDeleted(keyId: string): void {
  scope.getStore()?.deleted.add(keyId);
}

export function accessKeysDeletedHere(): ReadonlySet<string> {
  return scope.getStore()?.deleted ?? new Set();
}

function keyIdOf(record: unknown): string | undefined {
  const r = record as { resourceType?: unknown; physicalId?: unknown } | null | undefined;
  return r?.resourceType === ACCESS_KEY && typeof r.physicalId === 'string' && r.physicalId !== ''
    ? r.physicalId
    : undefined;
}

type Rows = Array<{ state?: unknown; heldForCredentialReaders?: unknown } | null>;

/** Whether a row other than `logicalId`'s own records `keyId`, or a Retain arm kept it. */
function otherRowKeeps(keys: StackAccessKeys, keyId: string, logicalId: string): boolean {
  if (keys.retained.has(keyId)) return true;
  for (const source of keys.sources) {
    const bag = source.resources;
    if (bag !== null && typeof bag === 'object') {
      for (const [id, record] of Object.entries(bag)) {
        if (id !== logicalId && keyIdOf(record) === keyId) return true;
      }
    }
    for (const rows of [source.supersededResources, source.orphans]) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows as Array<{ logicalId?: unknown; state?: unknown } | null>) {
        if (keyIdOf(row?.state) !== keyId) continue;
        if (rows === source.orphans || row?.logicalId !== logicalId) return true;
      }
    }
  }
  return false;
}

/** Whether the stack records `keyId`, and whether it holds it for readers; read live. */
function standingOf(keys: StackAccessKeys, keyId: string): { recorded: boolean; held: boolean } {
  let recorded = keys.retained.has(keyId);
  let held = keys.held.has(keyId);
  for (const source of keys.sources) {
    const bag = source.resources;
    if (bag !== null && typeof bag === 'object') {
      for (const record of Object.values(bag)) if (keyIdOf(record) === keyId) recorded = true;
    }
    if (Array.isArray(source.orphans)) {
      for (const row of source.orphans as Rows) if (keyIdOf(row?.state) === keyId) recorded = true;
    }
    if (!Array.isArray(source.supersededResources)) continue;
    for (const row of source.supersededResources as Rows) {
      if (keyIdOf(row?.state) !== keyId) continue;
      recorded = true;
      if (row?.heldForCredentialReaders !== undefined) held = true;
    }
  }
  return { recorded: recorded || held || keys.journalHeld.has(keyId), held };
}

/** The owner bound to a key the operating stack keeps for readers; `undefined` when not kept. */
export function heldAccessKeyOwner(keyId: string): { ownerUserId: string | undefined } | undefined {
  const keys = scope.getStore();
  if (keys === undefined) return undefined;
  let held = keys.held.has(keyId);
  let ownerUserId: string | undefined;
  for (const source of keys.sources) {
    if (!Array.isArray(source.supersededResources)) continue;
    for (const row of source.supersededResources as Rows) {
      if (keyIdOf(row?.state) !== keyId || row?.heldForCredentialReaders === undefined) continue;
      held = true;
      const id = (row.heldForCredentialReaders as { ownerUserId?: unknown } | null)?.ownerUserId;
      if (typeof id === 'string' && id !== '') ownerUserId = id;
    }
  }
  return held ? { ownerUserId } : undefined;
}

/** Whether the operating stack records `keyId` at all: never an orphan of a failed create. */
export function stackRecordsAccessKey(keyId: string): boolean {
  const keys = scope.getStore();
  return keys !== undefined && standingOf(keys, keyId).recorded;
}

/** Whether a delete of `keyId` itself is refused, and why; `undefined` lets it go ahead. */
export function accessKeyDeleteRefusal(
  keyId: string,
  userName: unknown,
  logicalId?: string
): { reason: string; message: string } | undefined {
  const keys = scope.getStore();
  const command = deleteKeptKeyCommand({ physicalId: keyId, properties: { UserName: userName } });
  if (keys === undefined) {
    return {
      reason: ACCESS_KEY_REFUSED_SKIP_REASON,
      message:
        safeMsg`Not deleting the access key ${keyId}: no stack operation that may delete it is ` +
        `running. Delete it with ${command} if nothing uses it.`,
    };
  }
  const standing = standingOf(keys, keyId);
  if (!keys.explicitDestroy && standing.held) return heldRefusal(keyId, command);
  if (!keys.explicitDestroy && keys.journalHeld.has(keyId)) {
    return {
      reason: ACCESS_KEY_HELD_SKIP_REASON,
      message:
        safeMsg`Not deleting the access key ${keyId}: this stack's rollback journal records that ` +
        safeMsg`resources may still read it. Run ${proseQuoted(cdkdRemedy('cdkd rollback'), '`')}, which ` +
        safeMsg`keeps it for them; delete it with ${command} only once nothing uses it.`,
    };
  }
  if (logicalId !== undefined && otherRowKeeps(keys, keyId, logicalId)) {
    return {
      reason: ACCESS_KEY_REFUSED_SKIP_REASON,
      message:
        safeMsg`Not deleting the access key ${keyId} of ${logicalId}: another record of this stack ` +
        `still holds the same key, or this operation kept it under a Retain policy. Drop this ` +
        `record with ${stateOrphanRecordRemedy(undefined, logicalId)}; delete the key with ` +
        `${command} only if nothing uses it.`,
    };
  }
  return undefined;
}

function heldRefusal(keyId: string, command: string): { reason: string; message: string } {
  return {
    reason: ACCESS_KEY_HELD_SKIP_REASON,
    message:
      safeMsg`Not deleting the access key ${keyId}: cdkd keeps it for resources that may ` +
      safeMsg`still use it. Change them so they no longer read it, delete it with ${command}, ` +
      `then run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}.`,
  };
}

/**
 * Which of `keyIds` any cdkd state in the bucket records; `unreadable` when that cannot be told
 * (no bucket reader in scope, or a listing or state that could not be read).
 */
export async function bucketRecordedKeys(
  keyIds: readonly string[]
): Promise<{ recorded: Set<string>; unreadable?: string }> {
  const records = scope.getStore()?.records;
  if (records === undefined) {
    return {
      recorded: new Set(),
      unreadable: 'no stack operation that can read the state bucket is running',
    };
  }
  let scan: KeyRecordsScan;
  try {
    scan = await records(new Set(keyIds));
  } catch (error) {
    return { recorded: new Set(), unreadable: describeAwsFailure(error).detail };
  }
  return {
    recorded: new Set(scan.records.map((hit) => hit.keyId)),
    ...(scan.unreadable !== undefined && { unreadable: scan.unreadable.detail }),
  };
}

/**
 * The refusal for deleting `userName` with access keys left: CloudFormation's handler deletes them
 * (#7117), and cdkd does too unless a cdkd state records one or the bucket cannot be read.
 */
export async function userAccessKeysRefusal(
  userName: string,
  keyIds: readonly string[],
  fresh = false
): Promise<{ reason: string; message: string } | undefined> {
  if (keyIds.length === 0) return undefined;
  const keys = scope.getStore();
  const commandFor = (id: string) =>
    deleteKeptKeyCommand({ physicalId: id, properties: { UserName: userName } });
  const rule =
    "CloudFormation deletes a user's remaining access keys; cdkd does too, except a key a cdkd " +
    'state records.';
  const head = safeMsg`Not deleting the IAM user ${userName}: `;
  if (keys?.records === undefined) {
    return {
      reason: ACCESS_KEY_REFUSED_SKIP_REASON,
      message:
        head +
        safeMsg`it still has access keys (${keyIds.join(', ')}) and no stack operation that can ` +
        `read the state bucket is running, so cdkd cannot tell whether a cdkd state records them. ` +
        `${rule} If nothing uses them, delete each with ${keyIds.map(commandFor).join('; ')}, then re-run.`,
    };
  }
  const why = new Map<string, string>();
  const selfHeld = new Set<string>();
  for (const id of keyIds) {
    const standing = standingOf(keys, id);
    if (standing.held) selfHeld.add(id);
    if (standing.recorded) {
      why.set(
        id,
        standing.held
          ? 'this stack keeps it for resources that may still use it'
          : 'this stack records it'
      );
    }
  }
  let scan: KeyRecordsScan;
  try {
    scan = await keys.records(new Set(keyIds), { fresh });
  } catch (error) {
    scan = { records: [], unreadable: { stacks: [], detail: describeAwsFailure(error).detail } };
  }
  for (const hit of scan.records) {
    if (why.has(hit.keyId)) continue;
    const where = describeStateRef(hit.ref);
    why.set(
      hit.keyId,
      hit.kind === 'current'
        ? safeMsg`it is ${hit.logicalId} of ${where}`
        : hit.kind === 'kept'
          ? `${where} keeps it for resources that may still read it`
          : hit.kind === 'retained'
            ? safeMsg`${where} left it in AWS under a Retain policy (${hit.logicalId})`
            : `it is a replaced copy ${where} deletes at its next deploy`
    );
  }
  if (why.size > 0) {
    const recorded = [...why.keys()];
    return {
      reason:
        scan.unreadable === undefined && recorded.every((id) => selfHeld.has(id))
          ? ACCESS_KEY_HELD_SKIP_REASON
          : ACCESS_KEY_REFUSED_SKIP_REASON,
      message:
        head +
        `a cdkd state records its access ${recorded.length === 1 ? 'key' : 'keys'} ` +
        recorded.map((id) => `${safeMsg`${id}`} (${why.get(id)!})`).join(', ') +
        `. ${rule} Once nothing uses one, delete it with ` +
        `${recorded.map(commandFor).join('; ')}, or remove it from the stack recording it, then re-run.`,
    };
  }
  if (scan.unreadable === undefined) return undefined;
  const { what, repair } = unreadableStatesText(scan.unreadable.stacks);
  return {
    reason: ACCESS_KEY_REFUSED_SKIP_REASON,
    message:
      head +
      safeMsg`it still has access keys (${keyIds.join(', ')}) and cdkd could not read ` +
      `${what} to check that no cdkd state records them (${scan.unreadable.detail}). ${rule} ` +
      `${repair} If nothing uses a key, delete it with ${keyIds.map(commandFor).join('; ')}.`,
  };
}

/** The IAM command deleting the kept key; a value unsafe to paste becomes a hole. */
export function deleteKeptKeyCommand(key: { physicalId: unknown; properties?: unknown }): string {
  const bag = key.properties;
  const userName =
    bag !== null && typeof bag === 'object'
      ? (bag as Record<string, unknown>)['UserName']
      : undefined;
  const opts = { plainIdent: true };
  return pasteableCommand('aws iam delete-access-key', [
    typeof userName === 'string'
      ? { flag: '--user-name', value: userName, hole: 'user-name', opts }
      : { flag: '--user-name', hole: 'user-name' },
    typeof key.physicalId === 'string'
      ? { flag: '--access-key-id', value: key.physicalId, hole: 'access-key-id', opts }
      : { flag: '--access-key-id', hole: 'access-key-id' },
  ]).command;
}

/** The IAM read checking which user now holds a kept key's recorded user name, and its keys. */
export function keptKeyOwnerCheckCommands(key: { properties?: unknown }): string[] {
  const bag = key.properties;
  const userName =
    bag !== null && typeof bag === 'object'
      ? (bag as Record<string, unknown>)['UserName']
      : undefined;
  const opts = { plainIdent: true };
  const user =
    typeof userName === 'string'
      ? { flag: '--user-name', value: userName, hole: 'user-name', opts }
      : { flag: '--user-name', hole: 'user-name' };
  return [
    pasteableCommand('aws iam get-user', [user]).command,
    pasteableCommand('aws iam list-access-keys', [user]).command,
  ];
}

// Fixed: a skip reason is substring-classified, so it carries no AWS text or not-found phrase.
/** The intended hold: a key this stack keeps for its readers, or a user owning only such keys. */
export const ACCESS_KEY_HELD_SKIP_REASON =
  'it is, or owns, an access key cdkd keeps for resources that may use it';
/** A refusal: the user still has an access key, or no stack operation may delete the key. */
export const ACCESS_KEY_REFUSED_SKIP_REASON =
  'it is, or owns, an access key this operation may not delete';

/** Whether a skip reason is one of this module's. */
export function isAccessKeySkipReason(reason: string | undefined): boolean {
  return reason === ACCESS_KEY_HELD_SKIP_REASON || reason === ACCESS_KEY_REFUSED_SKIP_REASON;
}
