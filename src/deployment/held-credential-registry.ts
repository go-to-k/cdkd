import { AsyncLocalStorage } from 'node:async_hooks';
import type { SupersededResourceRecord } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';

/**
 * Kept rotated access keys this process has seen in any stack's state or rollback, by key id.
 * Append-only: a key IAM reports gone can no longer be listed on a user or deleted.
 */
const held = new Map<string, { owner: string; userName: unknown }>();

const explicitDestroy = new AsyncLocalStorage<ReadonlySet<string>>();

const ownerKey = (stackName: string, region: string | undefined): string =>
  `${stackName}\u0000${region ?? ''}`;

export function registerHeldCredentials(
  stackName: string,
  region: string | undefined,
  rows: unknown
): void {
  if (!Array.isArray(rows) || rows.length === 0) return;
  for (const row of rows as SupersededResourceRecord[]) {
    if (row?.heldForCredentialReaders === undefined) continue;
    const state = row.state as {
      physicalId?: unknown;
      resourceType?: unknown;
      properties?: unknown;
    };
    if (state?.resourceType !== 'AWS::IAM::AccessKey' || typeof state.physicalId !== 'string') {
      continue;
    }
    const bag = state.properties as Record<string, unknown> | undefined;
    held.set(state.physicalId, { owner: ownerKey(stackName, region), userName: bag?.['UserName'] });
  }
}

export function hasHeldCredentials(): boolean {
  return held.size > 0;
}

/**
 * The ONLY bypass: an explicit destroy of the owning stack, and each nested child it destroys. A
 * child a parent deploy removes is not one.
 */
export function withExplicitDestroy<T>(
  stackName: string,
  region: string | undefined,
  fn: () => T
): T {
  const outer = explicitDestroy.getStore();
  return explicitDestroy.run(new Set([...(outer ?? []), ownerKey(stackName, region)]), fn);
}

/** The refusal for deleting `keyId`, or `undefined` when it is not a kept key (or destroy owns it). */
export function heldKeyRefusal(keyId: unknown, via?: string): string | undefined {
  if (typeof keyId !== 'string') return undefined;
  const entry = held.get(keyId);
  if (entry === undefined || explicitDestroy.getStore()?.has(entry.owner) === true)
    return undefined;
  const command = deleteKeptKeyCommand({
    physicalId: keyId,
    properties: { UserName: entry.userName },
  });
  return (
    safeMsg`Not deleting ${via ?? `the access key ${keyId}`}: cdkd keeps the access key ${keyId} for ` +
    `resources that may still use it. Change them so they no longer read it, delete it with ` +
    `${command}, then run cdkd deploy.`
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
export const HELD_KEY_SKIP_REASON =
  'it is, or owns, an access key cdkd keeps for resources that may still use it';

/** @internal tests only */
export function resetHeldCredentialsForTests(): void {
  held.clear();
}
