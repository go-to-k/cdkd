import { sameRegion } from '../utils/aws-partition.js';
import { hasReadableExportSet, importableOutputs } from '../types/state.js';
import { credentialValueJudgeOf } from '../provisioning/nested-output-credentials.js';
import type { ExportIndexEntry, ExportIndexStore } from './export-index-store.js';
import type { S3StateBackend } from './s3-state-backend.js';

export interface RegionalLookupOptions {
  /** A producer the consumer must not bind, such as the consumer itself. */
  skip?: (producerStack: string) => boolean;
  /** A listing or record read of the region check failed. */
  onReadFailure?: (error: unknown) => void;
}

/**
 * The index entry `Fn::ImportValue` binds from `consumerRegion`. One index holds one producer per
 * name across regions, while CloudFormation scopes an export to its region: a cross-region entry
 * yields to any producer this region's records hold. undefined sends the caller to its scan, as
 * does a region check that could not read every record: the other region's value is never taken
 * then.
 */
export async function lookupExportForRegion(
  index: Pick<ExportIndexStore, 'lookup'>,
  stateBackend: Pick<S3StateBackend, 'listStacks' | 'getState'>,
  exportName: string,
  consumerRegion: string,
  opts: RegionalLookupOptions = {}
): Promise<ExportIndexEntry | undefined> {
  const skipped = (producerStack: string): boolean => opts.skip?.(producerStack) === true;
  const entry = await index.lookup(exportName);
  if (!entry || skipped(entry.producerStack)) return undefined;
  if (sameRegion(entry.producerRegion, consumerRegion)) return entry;
  const { exporters, complete } = await regionExporters(
    stateBackend,
    consumerRegion,
    exportName,
    opts.onReadFailure
  );
  const home = exporters.filter((one) => !skipped(one.entry.producerStack));
  // A record from before `exportNames` counts every output as an export, so a declared one wins.
  const declared = home.find((one) => one.declared) ?? home[0];
  if (declared) return declared.entry;
  return complete ? entry : undefined;
}

async function regionExporters(
  stateBackend: Pick<S3StateBackend, 'listStacks' | 'getState'>,
  region: string,
  exportName: string,
  onReadFailure: RegionalLookupOptions['onReadFailure']
): Promise<{ exporters: { entry: ExportIndexEntry; declared: boolean }[]; complete: boolean }> {
  let refs;
  try {
    refs = (await stateBackend.listStacks()).filter(
      (ref) => ref.region === undefined || sameRegion(ref.region, region)
    );
  } catch (error) {
    onReadFailure?.(error);
    return { exporters: [], complete: false };
  }
  let complete = true;
  const read = await Promise.all(
    refs.map(async (ref) => {
      const recordRegion = ref.region ?? region;
      try {
        const got = await stateBackend.getState(ref.stackName, recordRegion, { readOnly: true });
        return { ref, recordRegion, state: got?.state };
      } catch (error) {
        complete = false;
        onReadFailure?.(error);
        return { ref, recordRegion, state: undefined };
      }
    })
  );
  const exporters: { entry: ExportIndexEntry; declared: boolean }[] = [];
  for (const { ref, recordRegion, state } of read) {
    if (!state || state.outputs === undefined || !hasReadableExportSet(state)) continue;
    const exported = importableOutputs(state);
    if (!Object.hasOwn(exported, exportName)) continue;
    const value = exported[exportName];
    exporters.push({
      entry: {
        value,
        producerStack: ref.stackName,
        producerRegion: recordRegion,
        ...(credentialValueJudgeOf(state)(value) && { credential: true as const }),
      },
      declared: state.exportNames !== undefined,
    });
  }
  return { exporters, complete };
}
