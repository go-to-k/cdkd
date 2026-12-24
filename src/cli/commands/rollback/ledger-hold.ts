/**
 * deleteState also deletes the create-token ledger, which can be the only record of a create sent
 * by a deploy killed before saving.
 */
import { recordRetainedForReadoption } from '../../../deployment/retained-readoption.js';
import {
  CREATE_BY_NAME_BASE,
  type CreateTokenLedger,
} from '../../../provisioning/providers/create-token-ledger.js';
import type { RolledBackCreate } from '../../../state/name-generation.js';
import {
  nestedStackHolding,
  type EmptyConsumerReader,
} from '../../../state/empty-consumer-record.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  removeStackRecord,
  type StackExportsRemover,
} from '../../../state/stack-record-removal.js';
import type { StackState } from '../../../types/state.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { releaseRegistryMarkerQuietly } from '../registry-release.js';
import { stackRegionShown } from './render.js';

/**
 * Use the replay's own ledger instance: its cached copy is persisted later and would undo a second
 * writer.
 */
export async function letGoTakenBackCreates(
  ledger: Pick<CreateTokenLedger, 'letGo'>,
  creates: readonly RolledBackCreate[],
  from: number
): Promise<number> {
  // Capture the length before the await, so a create noted meanwhile is handled next time.
  const through = creates.length;
  const letGo = creates
    .slice(from, through)
    .filter((create) => create.record !== undefined)
    .map((create) => create.logicalId);
  return letGo.length === 0 || (await ledger.letGo(letGo)) ? through : from;
}

export async function ledgerHoldsRecord(
  stateBackend: Pick<S3StateBackend, 'loadCreateTokenLedger'>,
  stackName: string,
  region: string,
  logger: ConsoleLogger
): Promise<boolean> {
  const kept = (why: string, byNameOnly = false): true => {
    const next = byNameOnly
      ? `Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} next: where such a resource exists, its create refuses the name and prints the ${proseQuoted(cdkdRemedy('cdkd import'))} that adopts it`
      : `Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} next, which takes such a resource back by its create token`;
    logger.warn(
      safeMsg`State for ${stackRegionShown(stackName, region)} kept: ${why} ${next}; ${proseQuoted(cdkdRemedy('cdkd destroy'))} of this record would drop the ledger, and with it the only record of that resource.`
    );
    return true;
  };
  try {
    const ledger = await stateBackend.loadCreateTokenLedger(stackName, region);
    const sent = Object.entries(ledger?.sent ?? {});
    const unundone = sent.map(([logicalId]) => logicalId);
    if (unundone.length === 0) return false;
    return kept(
      `the create-token ledger names ${unundone.join(', ')}, whose create no rollback undid, so a resource it made may still exist.`,
      sent.every(([, entry]) => entry.base.startsWith(CREATE_BY_NAME_BASE))
    );
  } catch (error) {
    logger.debug(safeMsg`Create-token ledger read failed: ${asIsMessage(String(error))}`);
    return kept(
      'the create-token ledger could not be read, so whether it names a create no rollback undid is unknown.'
    );
  }
}

/** Only this record names an import handed to a nested stack, so it outlives what that one kept. */
async function nestedStacksHoldRecord(
  stateBackend: EmptyConsumerReader,
  stackName: string,
  region: string,
  record: Pick<StackState, 'imports' | 'outputReads'>,
  logger: ConsoleLogger
): Promise<boolean> {
  if (!record.imports?.length && !record.outputReads?.length) return false;
  let why = 'its nested stacks could not be read, so whether they hold anything is unknown.';
  try {
    const holding = await nestedStackHolding(stateBackend, stackName, region);
    if (holding === undefined) return false;
    why =
      `its nested stack ${stackRegionShown(holding, region)} still holds something, which may ` +
      `use a value this record says it reads.`;
  } catch (error) {
    logger.debug(safeMsg`Nested stack read failed: ${asIsMessage(String(error))}`);
  }
  logger.warn(
    safeMsg`State for ${stackRegionShown(stackName, region)} kept: ${why} Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} next, which takes up what a nested stack kept. To give it up instead, run ${proseQuoted(cdkdRemedy('cdkd state destroy'))} on every nested stack below this one that has a state record, and only then ${proseQuoted(cdkdRemedy('cdkd destroy'))} on this one.`
  );
  return true;
}

export async function removeFullyRolledBackRecord(
  stateBackend: Parameters<typeof recordRetainedForReadoption>[0] &
    Parameters<typeof releaseRegistryMarkerQuietly>[0] &
    EmptyConsumerReader &
    Pick<S3StateBackend, 'loadCreateTokenLedger' | 'deleteState'>,
  exportIndex: StackExportsRemover,
  stackName: string,
  region: string,
  logger: ConsoleLogger,
  emptied: boolean,
  record: Pick<StackState, 'imports' | 'outputReads'>
): Promise<void> {
  if (!emptied || (await ledgerHoldsRecord(stateBackend, stackName, region, logger))) return;
  if (await nestedStacksHoldRecord(stateBackend, stackName, region, record, logger)) return;
  const { indexSettled } = await removeStackRecord(stateBackend, exportIndex, {
    stackName,
    region,
    mayPublish: true,
  });
  // Order matters: delete the record, then write the empty retained.json tombstone, then release
  // the registry marker.
  await recordRetainedForReadoption(stateBackend, stackName, region, [], logger);
  await releaseRegistryMarkerQuietly(stateBackend, stackName, region, logger);
  await indexSettled;
  logger.info(
    safeMsg`State for ${stackRegionShown(stackName, region)} removed (stack fully rolled back).`
  );
}
