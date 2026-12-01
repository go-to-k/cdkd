import { recordRetainedForReadoption } from '../../../deployment/retained-readoption.js';
import { type S3StateBackend } from '../../../state/s3-state-backend.js';
import { type StackState } from '../../../types/state.js';
import { type TemplateFormat } from '../../yaml-cfn.js';
import { releaseRegistryMarkerQuietly } from '../registry-release.js';
import {
  type ImportPlanEntry,
  type Phase2CreateEntry,
  type RecreateBeforePhase2Entry,
} from './plan-types.js';
import { type BucketNotificationRelease } from './bucket-notification-release.js';
import { type NestedStackRow } from './stack-tree.js';
import { phase2UpdateNeeded } from './template-overlay.js';

/**
 * Remove an exported stack's cdkd record, then (go-to-k/cdkd#4705) write its
 * empty `retained.json` -- the tombstone that ends an older cdkd's history
 * license, so a later `cdkd deploy` under this prefix never takes back a
 * resource CloudFormation now owns (review m1) -- then release its registry
 * marker when it is a top-level stack, so "a marker exists" keeps meaning "a
 * record exists under its prefix". The tombstone and the release are
 * non-fatal (warnings); the record's delete throws as before.
 */
export async function removeExportedStackRecord(
  stateBackend: Pick<
    S3StateBackend,
    | 'deleteState'
    | 'releaseRegistryMarker'
    | 'loadRetainedRecord'
    | 'saveRetainedResources'
    | 'ensureRetainedTombstone'
  >,
  stackName: string,
  region: string,
  logger: { warn(message: string): void; debug(message: string): void }
): Promise<void> {
  await stateBackend.deleteState(stackName, region);
  await recordRetainedForReadoption(stateBackend, stackName, region, [], logger);
  await releaseRegistryMarkerQuietly(stateBackend, stackName, region, logger);
}

/**
 * One cdkd stack's plan within a `runPerStackImportLoop` run, built in
 * its pre-flight and consumed by `runPerStackImportPhases`.
 */
export interface PerStackPlan {
  cdkdName: string;
  cfnName: string;
  region: string;
  template: Record<string, unknown>;
  templateFormat: TemplateFormat;
  state: StackState;
  phase1Imports: ImportPlanEntry[];
  phase2Creates: Phase2CreateEntry[];
  recreateBeforePhase2: RecreateBeforePhase2Entry[];
  /** go-to-k/cdkd#7491: the bucket rules taken off right before its phase 2. */
  releases: BucketNotificationRelease[];
  nestedStackRows: NestedStackRow[];
}

/**
 * Whether a stack of the tree runs phase 2 (go-to-k/cdkd#7436): resources to
 * create, or anything its Phase 1A / 1B templates leave out. Shared with the
 * failure messages, so a stack is told to run phase 2 exactly when it would.
 */
export function stackNeedsPhase2(plan: PerStackPlan): boolean {
  return phase2UpdateNeeded({
    template: plan.template,
    phase1Imports: plan.phase1Imports,
    records: plan.state.resources,
    phase2Count: plan.phase2Creates.length + plan.recreateBeforePhase2.length,
    adoptedRows: plan.nestedStackRows.map((r) => r.logicalId),
  });
}
