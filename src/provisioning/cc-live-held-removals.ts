import { CC_READBACK_OMITTED_REMOVALS } from './cc-readback-omitted-removals.js';
import { holdsSetting } from './cc-read-model-omitted-enablers.js';
import type { IdLogSink } from './cloud-control/id-log.js';
import type { CcWriteOnlyRemovalRefusal } from './cc-write-only-removals.js';
import type { ResourceState } from '../types/state.js';

export type CcModelReader = (
  resourceType: string,
  physicalId: string,
  log: IdLogSink
) => Promise<Record<string, unknown> | undefined>;

/** The read's own line names the physical id, which a NoEcho parameter can have supplied. */
const silent: IdLogSink = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  withheld: true,
};

/**
 * Drops the refusals whose recorded omission is stale: Cloud Control returns the key now, so its
 * removal reaches the handler. Reads only for a refusal; a failed read keeps it.
 */
export async function withoutLiveHeldRemovals(
  refusals: readonly CcWriteOnlyRemovalRefusal[],
  stateResources: Readonly<Record<string, ResourceState>>,
  readModel: CcModelReader
): Promise<CcWriteOnlyRemovalRefusal[]> {
  const models = new Map<string, Promise<Record<string, unknown> | undefined>>();
  const modelOf = (
    row: CcWriteOnlyRemovalRefusal
  ): Promise<Record<string, unknown> | undefined> => {
    let model = models.get(row.logicalId);
    if (model === undefined) {
      const { physicalId } = stateResources[row.logicalId]!;
      model = Promise.resolve()
        .then(() => readModel(row.resourceType, physicalId, silent))
        .catch(() => undefined);
      models.set(row.logicalId, model);
    }
    return model;
  };
  const kept = await Promise.all(
    refusals.map(async (row) => {
      if (row.readbackOmitted !== true) return true;
      // CloudFormation was measured to fail this one whatever the read returns.
      if (CC_READBACK_OMITTED_REMOVALS.get(row.resourceType)?.[row.property]?.cfn === 'fails') {
        return true;
      }
      const model = await modelOf(row);
      return model === undefined || !holdsSetting(model[row.property]);
    })
  );
  return refusals.filter((_, i) => kept[i]);
}
