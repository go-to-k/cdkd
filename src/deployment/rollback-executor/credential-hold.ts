import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { deleteKeptKeyCommand } from '../stack-access-keys.js';
import { shownLogicalId } from './messages.js';
import type {
  HeldCredentialHolder,
  HeldCredentialReaders,
  ResourceState,
} from '../../types/state.js';
import type { CompletedOperation, FailedOperation, RollbackExecutorContext } from './types.js';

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

export { deleteKeptKeyCommand } from '../stack-access-keys.js';

/** Lower-cased owner names of the kept keys among `rows`: what display and execution both read. */
export function keptKeyOwnerNames(
  rows: Iterable<{ state: ResourceState; heldForCredentialReaders?: unknown }>
): Set<string> {
  const names = new Set<string>();
  for (const row of rows) {
    if (row.heldForCredentialReaders === undefined) continue;
    if (row.state?.resourceType !== 'AWS::IAM::AccessKey') continue;
    const owner = userNameOf(row.state);
    // IAM user names are case-insensitive.
    if (typeof owner === 'string' && owner !== '') names.add(owner.toLowerCase());
  }
  return names;
}

/**
 * Whether an IAM user owns a kept key among `rows`, by name only: an unreadable owner excludes no
 * user, so its delete stays listed and the user delete itself refuses the key.
 */
export function keptKeyOwnerTest(
  rows: readonly { state: ResourceState; heldForCredentialReaders?: unknown }[]
): (userName: unknown) => boolean {
  const names = keptKeyOwnerNames(rows);
  return (userName) => typeof userName === 'string' && names.has(userName.toLowerCase());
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
    'no cdkd delete but an explicit destroy of the stack removes it; it drops the record only ' +
    'once IAM reports the key gone. ' +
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
  stateResources: Record<string, ResourceState>,
  ownerUserId?: string
): HeldCredentialReaders | undefined {
  if (readers.length === 0) return undefined;
  return {
    holders: readers.map((id) => holderOf(id, ops, stateResources)),
    ...(ownerUserId !== undefined && { ownerUserId }),
  };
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
    ...(later.ownerUserId === undefined &&
      earlier.ownerUserId !== undefined && { ownerUserId: earlier.ownerUserId }),
    holders: [...later.holders, ...earlier.holders.filter((h) => !seen.has(h.logicalId))],
  };
}

/** The held entries among `rows` whose key belongs to the IAM user named `userName`. */
export function heldKeysOfUser<
  T extends { state: ResourceState; heldForCredentialReaders?: unknown },
>(rows: readonly T[], userName: unknown): T[] {
  if (typeof userName !== 'string' || userName === '') return [];
  // IAM user names are case-insensitive.
  const wanted = userName.toLowerCase();
  return rows.filter((row) => {
    if (row.heldForCredentialReaders === undefined) return false;
    if (row.state?.resourceType !== 'AWS::IAM::AccessKey') return false;
    const owner = userNameOf(row.state);
    return typeof owner === 'string' && owner.toLowerCase() === wanted;
  });
}

/**
 * Each rotated key's owner's UserId, read once before any arm runs, only where that user's full
 * listing holds the key: a later deploy proves the key gone only against it. Unread is absent.
 */
export async function readHeldKeyOwnerIds(
  ctx: Pick<RollbackExecutorContext, 'providerRegistry'>,
  ops: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  const keys = ops.filter((op) => op.resourceType === 'AWS::IAM::AccessKey');
  if (keys.length === 0) return ids;
  let reader:
    | { readKeyOwnerId?: (userName: string, accessKeyId: string) => Promise<string | undefined> }
    | undefined;
  try {
    reader = ctx.providerRegistry.getProviderFor({
      resourceType: 'AWS::IAM::AccessKey',
      provisionedBy: 'sdk',
    }).provider as typeof reader;
  } catch {
    return ids;
  }
  if (typeof reader?.readKeyOwnerId !== 'function') return ids;
  await Promise.all(
    keys.map(async (op) => {
      const record = Object.hasOwn(stateResources, op.logicalId)
        ? stateResources[op.logicalId]
        : undefined;
      const userName = userNameOf(record ?? { properties: op.properties });
      if (typeof userName !== 'string' || userName === '' || typeof op.physicalId !== 'string') {
        return;
      }
      const id = await reader!.readKeyOwnerId!(userName, op.physicalId).catch(() => undefined);
      if (id !== undefined) ids.set(op.logicalId, id);
    })
  );
  return ids;
}
