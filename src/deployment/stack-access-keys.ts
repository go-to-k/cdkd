import { AsyncLocalStorage } from 'node:async_hooks';
import { safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';

/** A state of the operating stack, read only when a key or user delete asks. */
interface StateSource {
  resources?: unknown;
  supersededResources?: unknown;
}

/** One stack operation's view of the access keys it keeps for readers. */
interface StackAccessKeys {
  readonly explicitDestroy: boolean;
  readonly sources: StateSource[];
  /** Keys this operation keeps for readers before any state records the hold. */
  readonly held: Set<string>;
}

const scope = new AsyncLocalStorage<StackAccessKeys>();

/** When the journal segment a replay reverts was written: no rollback of it created a key before. */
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
 * holds for readers, except on `explicitDestroy`; with no scope it deletes none.
 */
export function withStackAccessKeys<T>(explicitDestroy: boolean, fn: () => T): T {
  return scope.run({ explicitDestroy, sources: [], held: new Set() }, fn);
}

/** Adds a state the operating stack loaded or writes; read only when a key delete asks. */
export function recordStackAccessKeys(state: StateSource | undefined): void {
  if (state !== undefined && state !== null) scope.getStore()?.sources.push(state);
}

/** A key the operation keeps for readers: no delete but the stack's explicit destroy takes it. */
export function noteHeldAccessKey(keyId: string): void {
  scope.getStore()?.held.add(keyId);
}

function keyIdOf(record: unknown): string | undefined {
  const r = record as { resourceType?: unknown; physicalId?: unknown } | null | undefined;
  return r?.resourceType === ACCESS_KEY && typeof r.physicalId === 'string' && r.physicalId !== ''
    ? r.physicalId
    : undefined;
}

type Rows = Array<{ state?: unknown; heldForCredentialReaders?: unknown } | null>;

/** Whether the stack records `keyId`, and whether it holds it for readers; read live. */
function standingOf(keys: StackAccessKeys, keyId: string): { recorded: boolean; held: boolean } {
  let recorded = false;
  let held = keys.held.has(keyId);
  for (const source of keys.sources) {
    const bag = source.resources;
    if (bag !== null && typeof bag === 'object') {
      for (const record of Object.values(bag)) if (keyIdOf(record) === keyId) recorded = true;
    }
    if (!Array.isArray(source.supersededResources)) continue;
    for (const row of source.supersededResources as Rows) {
      if (keyIdOf(row?.state) !== keyId) continue;
      recorded = true;
      if (row?.heldForCredentialReaders !== undefined) held = true;
    }
  }
  return { recorded: recorded || held, held };
}

/** Whether the operating stack records `keyId` at all: never an orphan of a failed create. */
export function stackRecordsAccessKey(keyId: string): boolean {
  const keys = scope.getStore();
  return keys !== undefined && standingOf(keys, keyId).recorded;
}

/** Whether a delete of `keyId` itself is refused, and why; `undefined` lets it go ahead. */
export function accessKeyDeleteRefusal(
  keyId: string,
  userName: unknown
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
  if (keys.explicitDestroy || !standingOf(keys, keyId).held) return undefined;
  return {
    reason: ACCESS_KEY_HELD_SKIP_REASON,
    message:
      safeMsg`Not deleting the access key ${keyId}: cdkd keeps it for resources that may ` +
      safeMsg`still use it. Change them so they no longer read it, delete it with ${command}, ` +
      `then run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}.`,
  };
}

/**
 * The refusal for deleting `userName` while it has any access key, as IAM's DeleteConflict: cdkd
 * never deletes a key with its user. Held when every key is one this stack keeps for readers.
 */
export function userAccessKeysRefusal(
  userName: string,
  keyIds: readonly string[]
): { reason: string; message: string } | undefined {
  if (keyIds.length === 0) return undefined;
  const keys = scope.getStore();
  const held = keyIds.filter((id) => keys !== undefined && standingOf(keys, id).held);
  const commands = keyIds
    .map((id) => deleteKeptKeyCommand({ physicalId: id, properties: { UserName: userName } }))
    .join('; ');
  return {
    reason:
      held.length === keyIds.length ? ACCESS_KEY_HELD_SKIP_REASON : ACCESS_KEY_REFUSED_SKIP_REASON,
    message:
      safeMsg`Not deleting the IAM user ${userName}: it still has access keys ` +
      safeMsg`(${keyIds.join(', ')}), and IAM refuses to delete a user that has access keys ` +
      `(DeleteConflict). ` +
      (held.length > 0
        ? safeMsg`cdkd keeps ${held.join(', ')} for resources that may still use it: ` +
          'change them first. '
        : '') +
      `If nothing uses them, delete each key with ${commands}, then re-run.`,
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
