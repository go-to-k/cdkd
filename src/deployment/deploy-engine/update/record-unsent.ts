import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceState } from '../../../types/state.js';
import { withoutSecretResends } from '../../secret-resends.js';
import { withRefreshedReadVersions } from '../read-provenance-moved.js';
import { withSplitTextRecorded } from './settle-split-pieces.js';

/** What a run that proved everything unchanged still records. */
export function recordUnsentUpdate(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  record: ResourceState,
  stateResources: Record<string, ResourceState>,
  proven: {
    provenanceUnchanged: Parameters<typeof withRefreshedReadVersions>[1];
    judgedSplits: Parameters<typeof withSplitTextRecorded>[1];
    desiredProps: Parameters<typeof withSplitTextRecorded>[2];
  }
): void {
  const now = (): ResourceState => stateResources[logicalId] ?? record;
  if (record.secretResends !== undefined) {
    stateResources[logicalId] = withoutSecretResends(now());
  }
  if (proven.provenanceUnchanged.length > 0) {
    stateResources[logicalId] = withRefreshedReadVersions(now(), proven.provenanceUnchanged);
  }
  if (proven.judgedSplits.size > 0) {
    stateResources[logicalId] = withSplitTextRecorded(
      now(),
      proven.judgedSplits,
      proven.desiredProps,
      engine.secretsRun.perResourceInputFingerprints.get(logicalId)
    );
  }
}
