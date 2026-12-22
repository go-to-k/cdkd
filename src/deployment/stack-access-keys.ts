import { AsyncLocalStorage } from 'node:async_hooks';
import { safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';

/** A state of the operating stack, read only when a key or user delete asks. */
interface StateSource {
  resources?: unknown;
  supersededResources?: unknown;
}

/** One stack operation's view of the access keys it may delete. */
interface StackAccessKeys {
  readonly explicitDestroy: boolean;
  readonly sources: StateSource[];
  /** Keys this attempt created. */
  readonly created: Set<string>;
  /** Keys this operation keeps for readers. */
  readonly held: Set<string>;
  /** Keys this operation let go (Retain, `--orphan`): no longer the stack's. */
  readonly letGo: Set<string>;
}

const scope = new AsyncLocalStorage<StackAccessKeys>();

const ACCESS_KEY = 'AWS::IAM::AccessKey';

/**
 * Runs one stack's deploy, destroy or rollback. A key or IAM user delete inside deletes only keys
 * this stack may delete; with no scope, none. `explicitDestroy`: its kept keys go with the stack.
 */
export function withStackAccessKeys<T>(explicitDestroy: boolean, fn: () => T): T {
  return scope.run(
    {
      explicitDestroy,
      sources: [],
      created: new Set(),
      held: new Set(),
      letGo: new Set(),
    },
    fn
  );
}

/** Adds a state the operating stack loaded or writes; read only when a key or user delete asks. */
export function recordStackAccessKeys(state: StateSource | undefined): void {
  if (state !== undefined && state !== null) scope.getStore()?.sources.push(state);
}

/** A key this attempt created is the stack's own. */
export function noteOwnAccessKey(keyId: string): void {
  scope.getStore()?.created.add(keyId);
}

/** A failed CREATE's orphan whose identity the rollback proved is that attempt's own key. */
export function noteProvenAccessKeyCreate(resourceType: unknown, keyId: unknown): void {
  if (resourceType === ACCESS_KEY && typeof keyId === 'string' && keyId !== '') {
    noteOwnAccessKey(keyId);
  }
}

/** A journaled completed CREATE proves its key was the failed attempt's own creation. */
export function noteJournaledAccessKeyCreates(
  ops: Iterable<{ changeType?: unknown; resourceType?: unknown; physicalId?: unknown }>
): void {
  for (const op of ops) {
    if (
      op.changeType === 'CREATE' &&
      op.resourceType === ACCESS_KEY &&
      typeof op.physicalId === 'string' &&
      op.physicalId !== ''
    ) {
      noteOwnAccessKey(op.physicalId);
    }
  }
}

/** A key the operation keeps for readers: no delete but the stack's explicit destroy takes it. */
export function noteHeldAccessKey(keyId: string): void {
  scope.getStore()?.held.add(keyId);
}

/** The operation let a resource go (Retain, `--orphan`): a key among them is no longer its own. */
export function noteAccessKeyLetGo(resourceType: unknown, keyId: unknown): void {
  if (resourceType === ACCESS_KEY && typeof keyId === 'string' && keyId !== '') {
    scope.getStore()?.letGo.add(keyId);
  }
}

type Verdict = 'own' | 'held' | 'kept' | 'foreign';

interface KeyRecord {
  id: string;
  deletionPolicy: unknown;
  updateReplacePolicy: unknown;
}

function keyRecord(record: unknown): KeyRecord | undefined {
  const r = record as
    | {
        resourceType?: unknown;
        physicalId?: unknown;
        deletionPolicy?: unknown;
        updateReplacePolicy?: unknown;
      }
    | null
    | undefined;
  if (r?.resourceType !== ACCESS_KEY || typeof r.physicalId !== 'string' || r.physicalId === '') {
    return undefined;
  }
  return {
    id: r.physicalId,
    deletionPolicy: r.deletionPolicy,
    updateReplacePolicy: r.updateReplacePolicy,
  };
}

// Per operation: a current key's delete follows DeletionPolicy (RetainExceptOnCreate deletes only
// the key this attempt created); an old copy's follows UpdateReplacePolicy alone.
function kept(policy: unknown, created: boolean): boolean {
  return policy === 'Retain' || (policy === 'RetainExceptOnCreate' && !created);
}

function bagOf(source: StateSource): Record<string, unknown> | undefined {
  const resources = source.resources;
  return resources !== null && typeof resources === 'object'
    ? (resources as Record<string, unknown>)
    : undefined;
}

/** Whether a later source records `logicalId` under another id: this record is then an old copy. */
function movedOn(keys: StackAccessKeys, from: number, logicalId: string, keyId: string): boolean {
  for (let i = keys.sources.length - 1; i > from; i--) {
    const bag = bagOf(keys.sources[i]!);
    if (bag === undefined || !Object.hasOwn(bag, logicalId)) continue;
    return keyRecord(bag[logicalId])?.id !== keyId;
  }
  return false;
}

/** Reads the operating stack's records of `keyId` now, so a record dropped since counts as gone. */
function verdictOf(keys: StackAccessKeys, keyId: string): Verdict {
  if (keys.letGo.has(keyId)) return 'kept';
  const created = keys.created.has(keyId);
  let own = created;
  let held = keys.held.has(keyId);
  let retained = false;
  keys.sources.forEach((source, index) => {
    for (const [logicalId, record] of Object.entries(bagOf(source) ?? {})) {
      const key = keyRecord(record);
      if (key?.id !== keyId) continue;
      const oldCopy = movedOn(keys, index, logicalId, keyId);
      if (kept(oldCopy ? key.updateReplacePolicy : key.deletionPolicy, created)) retained = true;
      own = true;
    }
    const rows = source.supersededResources;
    if (!Array.isArray(rows)) return;
    for (const row of rows as Array<{
      state?: unknown;
      updateReplacePolicy?: unknown;
      heldForCredentialReaders?: unknown;
    } | null>) {
      const key = keyRecord(row?.state);
      if (key?.id !== keyId) continue;
      if (kept(row?.updateReplacePolicy ?? key.updateReplacePolicy, created)) retained = true;
      if (row?.heldForCredentialReaders !== undefined) held = true;
      own = true;
    }
  });
  if (retained) return 'kept';
  if (!own) return 'foreign';
  return held ? 'held' : 'own';
}

/** Whether the operating stack records `keyId` at all: never an orphan of a failed create. */
export function stackRecordsAccessKey(keyId: string): boolean {
  const keys = scope.getStore();
  return keys !== undefined && verdictOf(keys, keyId) !== 'foreign';
}

/** Whether an IAM user delete may delete `keyId` with the user. */
export function strippableAccessKey(keyId: string): boolean {
  const keys = scope.getStore();
  if (keys === undefined) return false;
  const verdict = verdictOf(keys, keyId);
  return verdict === 'own' || (verdict === 'held' && keys.explicitDestroy);
}

/** Whether a delete of `keyId` itself is refused, and why; `undefined` lets it go ahead. */
export function accessKeyDeleteRefusal(
  keyId: string,
  userName: unknown
): { reason: string; message: string } | undefined {
  const keys = scope.getStore();
  if (keys !== undefined) {
    const verdict = verdictOf(keys, keyId);
    if (verdict === 'own' || (verdict === 'held' && keys.explicitDestroy)) return undefined;
    if (verdict === 'held') {
      return {
        reason: ACCESS_KEY_HELD_SKIP_REASON,
        message:
          safeMsg`Not deleting the access key ${keyId}: cdkd keeps it for resources that may ` +
          safeMsg`still use it. Change them so they no longer read it, delete it with ` +
          `${deleteKeptKeyCommand({ physicalId: keyId, properties: { UserName: userName } })}, ` +
          `then run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}.`,
      };
    }
  }
  return {
    reason: ACCESS_KEY_REFUSED_SKIP_REASON,
    message:
      safeMsg`Not deleting the access key ${keyId}: no stack operation that may delete it is ` +
      `running. Delete it with ` +
      `${deleteKeptKeyCommand({ physicalId: keyId, properties: { UserName: userName } })} ` +
      `if nothing uses it.`,
  };
}

/**
 * The refusal for deleting `userName` while it has keys this operation may not delete, with the
 * skip reason: held when every such key is one this stack keeps for its readers.
 */
export function userAccessKeysRefusal(
  userName: string,
  keyIds: readonly string[]
): { reason: string; message: string } | undefined {
  const keys = scope.getStore();
  const verdicts = keyIds.map((id) => [id, keys === undefined ? 'foreign' : verdictOf(keys, id)]);
  const blocking = verdicts.filter(
    ([, v]) => v !== 'own' && !(v === 'held' && keys?.explicitDestroy === true)
  );
  if (blocking.length === 0) return undefined;
  const ids = blocking.map(([id]) => id!);
  const kept = blocking.filter(([, v]) => v === 'held').map(([id]) => id!);
  const commands = ids
    .map((id) => deleteKeptKeyCommand({ physicalId: id, properties: { UserName: userName } }))
    .join('; ');
  return {
    reason:
      kept.length === ids.length ? ACCESS_KEY_HELD_SKIP_REASON : ACCESS_KEY_REFUSED_SKIP_REASON,
    message:
      safeMsg`Not deleting the IAM user ${userName}: it has access keys this stack does not own ` +
      safeMsg`or may not delete (${ids.join(', ')}), and IAM refuses to delete a user that has ` +
      `access keys (DeleteConflict). ` +
      (kept.length > 0
        ? safeMsg`cdkd keeps ${kept.join(', ')} for resources that may still use it: ` +
          'change them first. '
        : '') +
      `Delete each key (or remove it from the user's other stack) with ${commands}, then re-run.`,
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

// Fixed: a skip reason is substring-classified, so it carries no AWS text or not-found phrase.
/** The intended hold: a key this stack keeps for its readers, or a user owning only such keys. */
export const ACCESS_KEY_HELD_SKIP_REASON =
  'it is, or owns, an access key cdkd keeps for resources that may use it';
/** A refusal: the user owns a key this operation may not delete. */
export const ACCESS_KEY_REFUSED_SKIP_REASON =
  'it owns an access key this stack does not own or may not delete';

/** Whether a skip reason is one of this module's. */
export function isAccessKeySkipReason(reason: string | undefined): boolean {
  return reason === ACCESS_KEY_HELD_SKIP_REASON || reason === ACCESS_KEY_REFUSED_SKIP_REASON;
}
