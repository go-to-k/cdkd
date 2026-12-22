import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import { shownLogicalId } from './messages.js';
import type {
  HeldCredentialHolder,
  HeldCredentialReaders,
  ResourceState,
} from '../../types/state.js';
import type { CompletedOperation, FailedOperation } from './types.js';

/** The logical ids of `holders`, sorted; a malformed holder is named as unknown. */
export function heldCopyReaderNames(holders: unknown): string {
  const names = new Set<string>();
  let unnamed = !Array.isArray(holders);
  for (const holder of Array.isArray(holders) ? holders : []) {
    const { logicalId } = (holder ?? {}) as { logicalId?: unknown };
    if (typeof logicalId === 'string' && logicalId !== '') names.add(logicalId);
    else unnamed = true;
  }
  const shown = [...names].sort().map(shownLogicalId);
  if (unnamed || shown.length === 0) shown.push('a reader cdkd could not name');
  return shown.join(', ');
}

function userNameOf(key: { properties?: unknown }): unknown {
  const bag = key.properties;
  return bag !== null && typeof bag === 'object'
    ? (bag as Record<string, unknown>)['UserName']
    : undefined;
}

/** The IAM command deleting the kept key; a value unsafe to paste becomes a hole. */
export function deleteKeptKeyCommand(key: { physicalId: unknown; properties?: unknown }): string {
  const userName = userNameOf(key);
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

/** The remedy for a kept rotated key; no trailing period. */
export function heldCopyRemedy(
  key: { physicalId: unknown; properties?: unknown },
  held?: Pick<HeldCredentialReaders, 'user'>
): string {
  const deploy = proseQuoted(cdkdRemedy('cdkd deploy'), '`');
  const user =
    typeof held?.user?.logicalId === 'string'
      ? `, then deletes ${shownLogicalId(held.user.logicalId)}, the IAM user it kept for the key, ` +
        'unless the template still declares it'
      : '';
  return (
    'cdkd never deletes it; it drops the record only once IAM reports the key gone. ' +
    'To retire it: (1) change each reader named so it no longer reads the kept key, or remove ' +
    `it; (2) delete the kept key: ${deleteKeptKeyCommand(key)}; (3) the next ${deploy} drops ` +
    `the record${user}; (4) only then rotate the key again: IAM allows two access keys per ` +
    'user, so a rotation fails while this one is kept'
  );
}

/** A reader's identity for the warning, from its journaled op or its record. */
function holderOf(
  id: string,
  ops: readonly (CompletedOperation | FailedOperation)[],
  stateResources: Record<string, ResourceState>
): HeldCredentialHolder {
  const op = ops.find((o) => o.logicalId === id);
  const record = Object.hasOwn(stateResources, id) ? stateResources[id] : undefined;
  const resourceType = op?.resourceType ?? record?.resourceType;
  const physicalId = op?.physicalId ?? record?.physicalId;
  return {
    logicalId: id,
    ...(typeof resourceType === 'string' && { resourceType }),
    ...(typeof physicalId === 'string' && physicalId !== '' && { physicalId }),
  };
}

/** What a kept rotated key's superseded entry carries: the readers that started, by name. */
export function credentialHoldFor(
  readers: readonly string[],
  ops: readonly (CompletedOperation | FailedOperation)[],
  stateResources: Record<string, ResourceState>
): HeldCredentialReaders | undefined {
  if (readers.length === 0) return undefined;
  return { holders: readers.map((id) => holderOf(id, ops, stateResources)) };
}

/** `later`, keeping every holder and the user `earlier` named. */
export function mergeHolds(
  earlier: HeldCredentialReaders | undefined,
  later: HeldCredentialReaders
): HeldCredentialReaders {
  if (earlier === undefined) return later;
  const seen = new Set(later.holders.map((h) => h.logicalId));
  return {
    ...later,
    ...(later.user === undefined && earlier.user !== undefined && { user: earlier.user }),
    holders: [...later.holders, ...earlier.holders.filter((h) => !seen.has(h.logicalId))],
  };
}

/** The held entries among `rows` whose key belongs to the IAM user named `userName`. */
export function heldKeysOfUser<
  T extends { state: ResourceState; heldForCredentialReaders?: unknown },
>(rows: readonly T[], userName: unknown): T[] {
  if (typeof userName !== 'string' || userName === '') return [];
  return rows.filter(
    (row) =>
      row.heldForCredentialReaders !== undefined &&
      row.state?.resourceType === 'AWS::IAM::AccessKey' &&
      userNameOf(row.state) === userName
  );
}
