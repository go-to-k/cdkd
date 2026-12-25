import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { keptKeyOwnerNames } from '../rollback-executor/credential-hold.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { StackState, SupersededResourceRecord } from '../../types/state.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from '../rollback-executor/messages.js';
import {
  heldCopyReaderNames,
  heldCopyRemedy,
  heldKeysOfUser,
} from '../rollback-executor/credential-hold.js';
import { removeSuperseded, supersededResourcesOf } from '../superseded-resources.js';
import { keptKeyOwnerCheckCommands } from '../stack-access-keys.js';
import { resourceGone } from '../held-copy-gone.js';
import { heldAndCurrentKeyIds } from '../held-current-keys.js';
import type { Logger } from '../../types/config.js';

const ownerUserIdOf = (entry: SupersededResourceRecord): string | undefined => {
  const id: unknown = (entry.heldForCredentialReaders as { ownerUserId?: unknown } | undefined)
    ?.ownerUserId;
  return typeof id === 'string' && id !== '' ? id : undefined;
};

const isHeld = (entry: SupersededResourceRecord): boolean =>
  entry.heldForCredentialReaders !== undefined;

export const asHeld = (rows: Iterable<SupersededResourceRecord>): SupersededResourceRecord[] =>
  [...rows].map((row) => ({ heldForCredentialReaders: { holders: [] }, ...row }));

/** Per deploy: the held rows IAM reported gone at its start, by logical and physical id. */
const goneAtStart = new WeakMap<object, Promise<Set<string>>>();
const ownerRecorded = new WeakSet<object>();

const rowKey = (entry: SupersededResourceRecord): string =>
  JSON.stringify([entry.logicalId, entry.state?.physicalId ?? null]);

function readGone(
  engine: Pick<DeployEngine, 'providerRegistry'>,
  entry: SupersededResourceRecord,
  seen: Map<SupersededResourceRecord, string>
): Promise<boolean> {
  if (typeof entry.state?.physicalId !== 'string' || typeof entry.state.resourceType !== 'string') {
    return Promise.resolve(false);
  }
  return resourceGone(
    {
      logicalId: entry.logicalId,
      resourceType: entry.state.resourceType,
      physicalId: entry.state.physicalId,
      provisionedBy: entry.state.provisionedBy,
      properties: entry.state.properties,
    },
    engine,
    {
      ownerUserId: ownerUserIdOf(entry),
      // Recorded on the row in place: the deploy's next save persists it.
      onOwnerSeen: (userId) => {
        const held = entry.heldForCredentialReaders;
        if (held !== null && typeof held === 'object' && ownerUserIdOf(entry) === undefined) {
          held.ownerUserId = userId;
          ownerRecorded.add(engine);
        }
      },
      onUserNameSeen: (userName) => seen.set(entry, userName),
    }
  );
}

/**
 * Starts, at a deploy's start and beside its work, one IAM read of each kept rotated key (only
 * when one exists), warning for every key not reported gone; the cleanup drops the gone ones.
 * The deploy awaits it on every path, so the warning prints even when the deploy fails.
 */
export function settleHeldCredentialCopies(
  engine: Pick<DeployEngine, 'providerRegistry' | 'logger'>,
  stackName: string,
  state: Pick<StackState, 'supersededResources'> & Partial<Pick<StackState, 'resources'>>
): Promise<unknown> {
  // A key that is also a row's current one is in use: nothing about it is to retire.
  const current = heldAndCurrentKeyIds(state);
  const held = supersededResourcesOf(state).filter(
    (entry) => isHeld(entry) && !current.has(entry.state.physicalId)
  );
  const read =
    held.length === 0
      ? Promise.resolve(new Set<string>())
      : readHeld(engine, stackName, held).catch(() => new Set<string>());
  goneAtStart.set(engine, read);
  return read;
}

async function readHeld(
  engine: Pick<DeployEngine, 'providerRegistry' | 'logger'>,
  stackName: string,
  held: readonly SupersededResourceRecord[]
): Promise<Set<string>> {
  const gone = new Set<string>();
  const seen = new Map<SupersededResourceRecord, string>();
  const verdicts = await Promise.all(held.map((entry) => readGone(engine, entry, seen)));
  held.forEach((entry, index) => {
    if (verdicts[index] === true) {
      gone.add(rowKey(entry));
      return;
    }
    const readers = entry.heldForCredentialReaders as { holders?: unknown };
    engine.logger.warn(
      safeMsg`⚠ ${displayStackName(stackName)}: the replaced copy of ${shownLogicalId(entry.logicalId)} ` +
        safeMsg`(access key id ${displayPhysicalId(entry.state?.resourceType, entry.state?.physicalId)}) is kept: ` +
        safeMsg`${heldCopyReaderNames(readers?.holders)} may still read its secret. ` +
        safeMsg`${heldCopyRemedy(currentOwnerView(entry, seen.get(entry)), entry.heldForCredentialReaders)}.` +
        (entry.state?.resourceType === 'AWS::IAM::AccessKey' && ownerUserIdOf(entry) === undefined
          ? safeMsg` cdkd has not seen it on its user's key listing, so it cannot tell which IAM user owns it (the name may now be another user's) and keeps the record even if the key or that user is deleted. Check: ${keptKeyOwnerCheckCommands(entry.state).join(' and ')}. A later deploy that finds the key on that user records its owner, after which deleting the key drops the record; a record whose key is already gone stays until the stack is destroyed.`
          : '')
    );
  });
  return gone;
}

/** The kept key as its delete command addresses it: under the user the read found it on. */
function currentOwnerView(
  entry: SupersededResourceRecord,
  userName: string | undefined
): { physicalId: unknown; properties?: unknown } {
  const state = entry.state ?? { physicalId: undefined };
  if (userName === undefined) return state;
  const bag =
    state.properties !== null && typeof state.properties === 'object' ? state.properties : {};
  return { physicalId: state.physicalId, properties: { ...bag, UserName: userName } };
}

/** Whether this deploy's start read recorded a kept key's owner, which only a save persists. */
export async function heldKeyOwnerRecorded(engine: object): Promise<boolean> {
  await goneAtStart.get(engine);
  return ownerRecorded.has(engine);
}

/**
 * The carried rows to send no delete: every kept rotated key (one IAM reported gone at the
 * deploy's start also leaves `host`), and each old copy of an IAM user owning a key still kept.
 * Reads nothing: the deploy's start read IAM once.
 */
export async function credentialHeldCopies(
  engine: object,
  carried: readonly SupersededResourceRecord[],
  host?: Pick<StackState, 'supersededResources'>,
  dropped?: Set<SupersededResourceRecord>,
  logger?: Pick<Logger, 'info'>,
  /** Kept too, for a reader this stack still has. */
  owed: ReadonlySet<SupersededResourceRecord> = new Set()
): Promise<Set<SupersededResourceRecord>> {
  const held = carried.filter(isHeld);
  const unsent = new Set([...held, ...owed]);
  if (unsent.size === 0) return unsent;
  const gone = await goneAtStart.get(engine);
  for (const entry of held) {
    if (gone?.has(rowKey(entry)) !== true) continue;
    if (host !== undefined) removeSuperseded(host, entry);
    dropped?.add(entry);
    logger?.info(
      safeMsg`  The kept copy of ${shownLogicalId(entry.logicalId)} is gone from IAM; cdkd dropped its record`
    );
  }
  for (const entry of carried) {
    if (entry.state?.resourceType !== 'AWS::IAM::User') continue;
    // Also a key dropped this run: its user goes at the next deploy, which `cdkd diff` previews.
    if (heldKeysOfUser([...held, ...asHeld(owed)], entry.state.physicalId).length > 0)
      unsent.add(entry);
  }
  return unsent;
}

/** The user names owning a kept rotated key among `kept`. */
export function heldKeyUserNames(kept: Iterable<SupersededResourceRecord>): Set<string> {
  return keptKeyOwnerNames(kept);
}
