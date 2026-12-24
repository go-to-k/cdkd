/**
 * deleteState also deletes the create-token ledger, which can be the only record of a create sent
 * by a deploy killed before saving.
 */
import { recordRetainedForReadoption } from '../../../deployment/retained-readoption.js';
import {
  strangerRemedy,
  TrackedCopies,
  unsettledCreates,
  type ProviderSource,
} from '../../../provisioning/create-token-holders.js';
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

export async function ledgerHoldsRecord(
  stateBackend: Pick<S3StateBackend, 'loadCreateTokenLedger'>,
  stackName: string,
  region: string,
  logger: ConsoleLogger,
  providerFor: ProviderSource
): Promise<boolean> {
  const kept = (why: string, found: 'token' | 'name' | 'possible' = 'token'): true => {
    const next = {
      token: `Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} next, which takes such a resource back by its create token`,
      name: `Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} next: where such a resource exists, its create refuses the name and prints the ${proseQuoted(cdkdRemedy('cdkd import'))} that adopts it`,
      possible: `Delete it in AWS if this stack made it. ${strangerRemedy()}`,
    }[found];
    logger.warn(
      safeMsg`State for ${stackRegionShown(stackName, region)} kept: ${why} ${next}; ${proseQuoted(cdkdRemedy('cdkd destroy'))} of this record would drop the ledger, and with it the only record of that resource.`
    );
    return true;
  };
  try {
    const ledger = await stateBackend.loadCreateTokenLedger(stackName, region);
    // The record this guards is empty, so it tracks no resource.
    const left = await unsettledCreates(ledger?.sent ?? {}, {
      tracked: new TrackedCopies(),
      providerFor,
    });
    if (left.length === 0) return false;
    return kept(
      `a create that the create-token ledger names may have left a resource that no rollback deleted: ${left
        .map(({ logicalId, why }) => `${logicalId} (${why})`)
        .join('; ')}.`,
      left.every(({ byName }) => byName)
        ? 'name'
        : left.some(({ exact, byName }) => exact && !byName)
          ? 'token'
          : 'possible'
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
  record: Pick<StackState, 'imports' | 'outputReads'>,
  providerFor: ProviderSource
): Promise<void> {
  if (!emptied || (await ledgerHoldsRecord(stateBackend, stackName, region, logger, providerFor))) {
    return;
  }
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
