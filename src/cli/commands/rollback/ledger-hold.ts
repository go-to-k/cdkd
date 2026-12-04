/**
 * go-to-k/cdkd#7704: `cdkd rollback` and the stack's create-token ledger.
 *
 * `deleteState` deletes the ledger with the record, and the ledger can be the
 * ONLY record of a create a later deploy sent and was killed before saving: no
 * journal segment names it. So the replay lets go of each create it took back
 * (its entry goes and the nonce rotates, as `cdkd orphan` lets a resource go),
 * and a first deploy's rollback keeps its emptied record -- and so the ledger
 * -- while the ledger still names any create. The next deploy re-sends that
 * token and gets the resource back.
 */
import { recordRetainedForReadoption } from '../../../deployment/retained-readoption.js';
import type { CreateTokenLedger } from '../../../provisioning/providers/create-token-ledger.js';
import type { RolledBackCreate } from '../../../state/name-generation.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { releaseRegistryMarkerQuietly } from '../registry-release.js';
import { stackRegionShown } from './render.js';

/**
 * Let go of `creates[from..]` whose RECORD the replay took back: a failed
 * create's re-run with no record (`'gone'`, an id recovered from the error)
 * took nothing back this time, and its entry may name a resource a later
 * deploy re-made. Through the replay's own ledger instance, whose cached copy
 * a Retain or a re-create persists later (a second writer would be undone).
 * Answers the index to resume from: unchanged when the write failed, which
 * leaves the entries and only keeps the record.
 */
export async function letGoTakenBackCreates(
  ledger: Pick<CreateTokenLedger, 'letGo'>,
  creates: readonly RolledBackCreate[],
  from: number
): Promise<number> {
  // Taken before the await: a create noted meanwhile goes next time.
  const through = creates.length;
  const letGo = creates
    .slice(from, through)
    .filter((create) => create.record !== undefined)
    .map((create) => create.logicalId);
  return letGo.length === 0 || (await ledger.letGo(letGo)) ? through : from;
}

/**
 * Whether the ledger keeps a first deploy's emptied record: it names a create
 * no rollback undid, or cannot be read. Warns with the way out either way.
 */
export async function ledgerHoldsRecord(
  stateBackend: Pick<S3StateBackend, 'loadCreateTokenLedger'>,
  stackName: string,
  region: string,
  logger: ConsoleLogger
): Promise<boolean> {
  const kept = (why: string): true => {
    logger.warn(
      safeMsg`State for ${stackRegionShown(stackName, region)} kept: ${why} Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} next, which takes such a resource back by its create token; ${proseQuoted(cdkdRemedy('cdkd destroy'))} of this record would drop the ledger, and with it the only record of that resource.`
    );
    return true;
  };
  try {
    const ledger = await stateBackend.loadCreateTokenLedger(stackName, region);
    const unundone = Object.keys(ledger?.sent ?? {});
    if (unundone.length === 0) return false;
    return kept(
      `the create-token ledger names ${unundone.join(', ')}, whose create no rollback undid, so a resource it made may still exist.`
    );
  } catch (error) {
    logger.debug(safeMsg`Create-token ledger read failed: ${asIsMessage(String(error))}`);
    return kept(
      'the create-token ledger could not be read, so whether it names a create no rollback undid is unknown.'
    );
  }
}

/**
 * The terminal state of a rollback: when `emptied` (the oldest segment was a
 * first deploy's, every segment replayed, no record, no surviving orphan, no
 * superseded old resource still to delete), state.json goes so `cdkd list`
 * shows no ghost stack.
 *
 * `emptied` is false when this rollback left something in AWS (issue #2934):
 * a `DeletionPolicy: Retain` resource survives the rollback, and the record of
 * it is the ONLY thing that lets the next deploy re-adopt it rather than
 * collide with the deterministic name it still holds -- in exactly the
 * first-deploy-fails flow the record exists for, since that flow is where
 * `resources` ends up empty. A stack with records is not a ghost. The
 * automatic rollback never deletes state at all, so this also removes a
 * disagreement between the two paths, though only in the orphan case.
 *
 * go-to-k/cdkd#7704: nor while the create-token ledger, which `deleteState`
 * deletes too, names a create no rollback undid ({@link ledgerHoldsRecord}).
 */
export async function removeFullyRolledBackRecord(
  stateBackend: Parameters<typeof recordRetainedForReadoption>[0] &
    Parameters<typeof releaseRegistryMarkerQuietly>[0] &
    Pick<S3StateBackend, 'loadCreateTokenLedger' | 'deleteState'>,
  stackName: string,
  region: string,
  logger: ConsoleLogger,
  emptied: boolean
): Promise<void> {
  if (!emptied || (await ledgerHoldsRecord(stateBackend, stackName, region, logger))) return;
  await stateBackend.deleteState(stackName, region);
  // go-to-k/cdkd#4705: the record is gone, so the empty retained.json (the
  // tombstone that ends an older cdkd's history license) and then the
  // registry marker follow it -- record, tombstone, marker, as on every other
  // path that removes a record. Both non-fatal.
  await recordRetainedForReadoption(stateBackend, stackName, region, [], logger);
  await releaseRegistryMarkerQuietly(stateBackend, stackName, region, logger);
  logger.info(
    safeMsg`State for ${stackRegionShown(stackName, region)} removed (stack fully rolled back).`
  );
}
