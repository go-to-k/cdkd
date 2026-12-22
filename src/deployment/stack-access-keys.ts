import { AsyncLocalStorage } from 'node:async_hooks';
import { safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';

/** The access keys the stack an operation acts on owns, and those it keeps for readers. */
interface StackAccessKeys {
  readonly own: Set<string>;
  readonly held: Set<string>;
  readonly explicitDestroy: boolean;
}

const scope = new AsyncLocalStorage<StackAccessKeys>();

const ACCESS_KEY = 'AWS::IAM::AccessKey';

/**
 * Runs one stack's deploy, destroy or rollback. An IAM user delete inside strips only the keys this
 * stack owns; with no scope it owns none. `explicitDestroy`: its kept keys go with the stack.
 */
export function withStackAccessKeys<T>(explicitDestroy: boolean, fn: () => T): T {
  return scope.run({ own: new Set(), held: new Set(), explicitDestroy }, fn);
}

function accessKeyId(record: unknown): string | undefined {
  const r = record as { resourceType?: unknown; physicalId?: unknown } | null | undefined;
  return r?.resourceType === ACCESS_KEY && typeof r.physicalId === 'string' && r.physicalId !== ''
    ? r.physicalId
    : undefined;
}

/** Adds the keys a loaded state records: its resources' and superseded copies', kept ones apart. */
export function recordStackAccessKeys(
  state: { resources?: unknown; supersededResources?: unknown } | undefined
): void {
  const keys = scope.getStore();
  if (keys === undefined || state === undefined) return;
  const resources = state.resources;
  if (resources !== null && typeof resources === 'object') {
    for (const record of Object.values(resources as Record<string, unknown>)) {
      const id = accessKeyId(record);
      if (id !== undefined) keys.own.add(id);
    }
  }
  noteSupersededAccessKeys(state.supersededResources);
}

/** Superseded copies: a kept one is held, any other the stack's own. */
export function noteSupersededAccessKeys(rows: unknown): void {
  const keys = scope.getStore();
  if (keys === undefined || !Array.isArray(rows)) return;
  for (const row of rows as Array<{ state?: unknown; heldForCredentialReaders?: unknown } | null>) {
    const id = accessKeyId(row?.state);
    if (id === undefined) continue;
    keys.own.add(id);
    if (row?.heldForCredentialReaders !== undefined) keys.held.add(id);
  }
}

/** A key this operation created is the stack's own. */
export function noteOwnAccessKey(keyId: string): void {
  scope.getStore()?.own.add(keyId);
}

/** A key the operation keeps for readers: no delete but the stack's explicit destroy takes it. */
export function noteHeldAccessKey(keyId: string): void {
  const keys = scope.getStore();
  keys?.own.add(keyId);
  keys?.held.add(keyId);
}

/** Whether the operating stack records `keyId`: never an orphan of a failed create. */
export function stackRecordsAccessKey(keyId: string): boolean {
  return scope.getStore()?.own.has(keyId) === true;
}

/** Whether an IAM user delete may delete `keyId` with the user. */
export function strippableAccessKey(keyId: string): boolean {
  const keys = scope.getStore();
  return (
    keys !== undefined && keys.own.has(keyId) && (keys.explicitDestroy || !keys.held.has(keyId))
  );
}

/** The refusal for deleting a kept key outside its stack's explicit destroy. */
export function heldAccessKeyRefusal(keyId: string, userName: unknown): string | undefined {
  const keys = scope.getStore();
  if (keys === undefined || keys.explicitDestroy || !keys.held.has(keyId)) return undefined;
  return (
    safeMsg`Not deleting the access key ${keyId}: cdkd keeps it for resources that may still use ` +
    `it. Change them so they no longer read it, delete it with ` +
    `${deleteKeptKeyCommand({ physicalId: keyId, properties: { UserName: userName } })}, then run cdkd deploy.`
  );
}

/** The refusal for deleting `userName` while it has keys this stack may not delete, else `undefined`. */
export function userAccessKeysRefusal(
  userName: string,
  keyIds: readonly string[]
): string | undefined {
  const blocking = keyIds.filter((id) => !strippableAccessKey(id));
  if (blocking.length === 0) return undefined;
  const keys = scope.getStore();
  const kept = blocking.filter((id) => keys?.held.has(id) === true);
  const commands = blocking
    .map((id) => deleteKeptKeyCommand({ physicalId: id, properties: { UserName: userName } }))
    .join('; ');
  return (
    safeMsg`Not deleting the IAM user ${userName}: it has access keys this stack does not own or ` +
    safeMsg`keeps for its readers (${blocking.join(', ')}), and CloudFormation refuses such a delete ` +
    `too (DeleteConflict). ` +
    (kept.length > 0
      ? safeMsg`cdkd keeps ${kept.join(', ')} for resources that may still use it: change them first. `
      : '') +
    `Delete or move each key (${commands}), then re-run.`
  );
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

/** Fixed: a skip reason is substring-classified, so it carries no AWS text or not-found phrase. */
export const ACCESS_KEY_SKIP_REASON =
  'it is, or owns, an access key this stack does not own or keeps for resources that may use it';
