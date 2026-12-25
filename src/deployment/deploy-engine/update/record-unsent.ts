import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceState } from '../../../types/state.js';
import { secretResendOf, withoutSecretResends } from '../../secret-resends.js';
import { secretMoveReadBy } from '../sent-verdicts.js';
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

/** Call for a resource not sent because AWS holds its secrets: they serve its readers. */
export function noteProvenHeld(
  engine: Pick<DeployEngine, 'secretsRun'>,
  record: ResourceState,
  logicalId: string,
  /** By what the record says it was last sent. */
  unmoved: ReadonlySet<string>,
  readBack: readonly string[]
): void {
  engine.secretsRun.provenHeldKeys.set(
    logicalId,
    new Set([
      ...readBack,
      ...[...unmoved].filter((key) => secretResendOf(record, key) === undefined),
    ])
  );
}

/** The same for a reader of such resources that nothing changed. */
export function noteUnmovedReads(
  engine: Parameters<typeof secretMoveReadBy>[0],
  record: ResourceState,
  logicalId: string,
  desired: Readonly<Record<string, unknown>>,
  conditions: Record<string, boolean> | undefined
): void {
  const unmoved = Object.keys(desired).filter(
    (key) => secretMoveReadBy(engine, desired[key], conditions) === 'same'
  );
  if (unmoved.length > 0) noteProvenHeld(engine, record, logicalId, new Set(unmoved), []);
}
